import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApiChannel } from "../src/api/server.js";
import { RunRegistry } from "../src/api/runs.js";
import type { Inbound } from "../src/types.js";

type Fixture = { name: string; fields: Record<string, unknown>; status: number; model?: string };
const cases: Fixture[] = [
  { name: "omitted", fields: {}, status: 202 },
  { name: "blank", fields: { model: "  ", provider: "" }, status: 202 },
  { name: "full model", fields: { model: " one/model " }, status: 202, model: "one/model" },
  { name: "alias and provider", fields: { model: "model", provider: "custom:one" }, status: 202, model: "one/model" },
  { name: "provider only", fields: { provider: "one" }, status: 202 },
  ...["model", "provider"].flatMap(field => [null, false, 0, 42, [], {}].map((value, i) => ({ name: `${field} invalid ${i}`, fields: { [field]: value }, status: 400 }))),
];
for (const fixture of cases) test(`HTTP routing selector: ${fixture.name}`, async () => {
  const delivered: Inbound[] = [];
  const dir = await mkdtemp(path.join(tmpdir(), "routing-"));
  const runs = new RunRegistry(path.join(dir, "runs.json"));
  const api = new ApiChannel({ key: "fixture", host: "127.0.0.1", port: 0, agent: "fixture", runs, cancel: async () => false, models: async () => ["one/model"], defaultModel: () => "one/model" });
  await api.start(async input => { delivered.push(input); });
  try {
    const response = await fetch(`http://127.0.0.1:${api.address!.port}/v1/runs`, { method: "POST", headers: { Authorization: "Bearer fixture", "Content-Type": "application/json", "Idempotency-Key": "fixture" }, body: JSON.stringify({ input: "actual input", ...fixture.fields }) });
    assert.equal(response.status, fixture.status);
    if (fixture.status === 400) {
      assert.equal((await response.json() as any).error.code, "invalid_request");
      assert.equal(delivered.length, 0);
      assert.equal(runs.byIdempotencyKey("fixture"), undefined);
    } else {
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].turn?.model, fixture.model);
    }
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});
