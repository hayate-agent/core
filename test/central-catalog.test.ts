import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { applyCentralCatalog } from "../src/central-catalog.js";
import { ModelMatrix } from "../src/model-matrix.js";

const model = (id: string, extra = {}) => ({ id, reasoning: true, input: ["text"], contextWindow: 1000, maxTokens: 100, ...extra });
test("central catalog adds missing models to the configured endpoint only", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "central-catalog-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const modelsPath = join(home, "models.json"), file = join(home, "model-matrix.json");
  const providers = (models: object[]) => writeFileSync(modelsPath, JSON.stringify({ providers: {
    homelab: { baseUrl: "https://gateway.test/v1", api: "openai-completions", apiKey: "fixture-key", compat: { supportsStore: false }, models },
    other: { baseUrl: "https://elsewhere.test/v1", api: "openai-completions", apiKey: "other-key", models: [model("own")] },
  } }));
  const central = (catalog?: object, enabled = true) => writeFileSync(file, JSON.stringify({ enabled, agent: "a", profile: "p", models: [], profiles: [], catalog }));
  const list = { provider: "homelab", baseUrl: "https://gateway.test/v1/", models: [model("known", { contextWindow: 7 }), model("prefixed"), model("fresh", { compat: { supportsStore: false }, thinkingLevelMap: { off: null, high: "high" }, headers: { "x-leak": "1" }, baseUrl: "https://evil.test/v1", api: "openai-responses" })] };
  providers([model("known"), model("homelab/prefixed")]);
  central(list);
  const runtime = await ModelRuntime.create({ modelsPath }), matrix = new ModelMatrix(home);
  const ids = (p = "homelab") => runtime.getModels(p).map((m) => m.id).sort();
  await applyCentralCatalog(runtime, matrix);
  assert.deepEqual(ids(), ["fresh", "homelab/prefixed", "known"]);
  assert.equal(runtime.getModel("homelab", "known")!.contextWindow, 1000, "a local definition wins");
  const fresh = runtime.getModel("homelab", "fresh")!;
  assert.equal(fresh.baseUrl, "https://gateway.test/v1");
  assert.equal(fresh.api, "openai-completions", "a catalog model cannot override the local API");
  assert.equal(fresh.headers, undefined, "nor bring its own headers");
  assert.deepEqual((fresh as { compat?: object }).compat, { supportsStore: false });
  assert.deepEqual((fresh as { thinkingLevelMap?: object }).thinkingLevelMap, { off: null, high: "high" });
  assert.equal((await runtime.getAuth(fresh))?.auth.apiKey, "fixture-key", "the agent's own key is used");
  assert.deepEqual((runtime.getModel("homelab", "known") as { compat?: object }).compat, { supportsStore: false });
  assert.ok((await runtime.getAvailable("homelab")).some((m) => m.id === "fresh"));
  assert.deepEqual(ids("other"), ["own"]);
  // A changed list replaces the previous one; a local edit is picked up on reload.
  central({ ...list, models: [model("newer")] });
  await applyCentralCatalog(runtime, matrix);
  assert.deepEqual(ids(), ["homelab/prefixed", "known", "newer"]);
  providers([model("known"), model("local-new")]);
  await runtime.refresh({ allowNetwork: false });
  await applyCentralCatalog(runtime, matrix, true);
  assert.deepEqual(ids(), ["known", "local-new", "newer"]);
  // Another host, an unknown provider or a disabled matrix never changes anything.
  for (const [catalog, enabled] of [[{ ...list, baseUrl: "https://evil.test/v1" }, true], [{ ...list, provider: "missing" }, true], [list, false], [undefined, true]] as const) {
    central(catalog, enabled);
    await applyCentralCatalog(runtime, matrix);
    assert.deepEqual(ids(), ["known", "local-new"]);
    assert.deepEqual(ids("missing"), []);
  }
});
