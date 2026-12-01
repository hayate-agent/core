import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiChannel } from "../src/api/server.js";
import { RunRegistry } from "../src/api/runs.js";

const fixtures: { name: string; reasoning: unknown; status: number; thinking?: string }[] = [
  { name: "omitted effort", reasoning: {}, status: 202 },
  { name: "empty legacy string", reasoning: { effort: "" }, status: 202 },
  ...["off", "minimal", "low", "medium", "high", "xhigh"].map(effort => ({ name: effort, reasoning: { effort }, status: 202, thinking: effort })),
  { name: "mixed case", reasoning: { effort: "HIGH" }, status: 202, thinking: "high" },
  { name: "none alias", reasoning: { effort: "none" }, status: 202, thinking: "off" },
  { name: "unsupported string", reasoning: { effort: "bogus" }, status: 400 },
  ...[null, false, true, 0, 3, [], ["high"], [["low"]], {}].map((effort, i) => ({ name: `invalid type ${i}`, reasoning: { effort }, status: 400 })),
  { name: "disabled short circuit", reasoning: { enabled: false, effort: ["high"] }, status: 202, thinking: "off" },
];
for (const fixture of fixtures) test(fixture.name, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "api-effort-"));
  const received: unknown[] = [];
  const key = "fixture-effort";
  const api = new ApiChannel({ key, host: "127.0.0.1", port: 0, agent: "fixture", runs: new RunRegistry(path.join(dir, "runs.json")), cancel: async () => false, models: async () => [] });
  try {
    await api.start(async input => { received.push(input.turn?.thinking); });
    const response = await fetch(`http://127.0.0.1:${api.address!.port}/v1/runs`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ input: "hello", model_options: { reasoning: fixture.reasoning } }) });
    await response.text();
    assert.equal(response.status, fixture.status);
    assert.deepEqual(received, fixture.status === 202 ? [fixture.thinking] : []);
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});
