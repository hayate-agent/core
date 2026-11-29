import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiChannel } from "../src/api/server.js";
import { RunRegistry } from "../src/api/runs.js";

const invalid = [null, [], false, true, 42, "high"];
const fixtures = [
  ...invalid.map(value => ({ name: `model_options=${JSON.stringify(value)}`, fields: { model_options: value }, status: 400 })),
  ...invalid.map(value => ({ name: `reasoning=${JSON.stringify(value)}`, fields: { model_options: { reasoning: value } }, status: 400 })),
  ...[{}, { model_options: {} }, { model_options: { reasoning: {} } }, { model_options: { reasoning: { enabled: false } } }, { model_options: { reasoning: { effort: "high" } } }].map((fields, index) => ({ name: `valid-${index}`, fields, status: 202 })),
];
for (const fixture of fixtures) test(fixture.name, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "api-options-"));
  const key = ["fixture", "key"].join("-");
  let admissions = 0;
  const api = new ApiChannel({ key, host: "127.0.0.1", port: 0, agent: "fixture", runs: new RunRegistry(path.join(dir, "runs.json")), cancel: async () => false, models: async () => ["gw/model"], defaultModel: () => "gw/model", log: () => {} });
  await api.start(async () => { admissions++; });
  try {
    const response = await fetch(`http://127.0.0.1:${api.address!.port}/v1/runs`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ input: "fixture", ...fixture.fields }) });
    assert.equal(response.status, fixture.status);
    const body = await response.json() as any;
    if (fixture.status === 400) { assert.equal(admissions, 0); assert.equal(body.error.code, "invalid_request"); }
    else assert.equal(admissions, 1);
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});
