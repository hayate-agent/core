import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiChannel } from "../src/api/server.js";
import { RunRegistry } from "../src/api/runs.js";

const cases: { name: string; effort?: unknown; enabled?: boolean; valid: boolean; thinking?: string }[] = [
  { name: "absent", valid: true },
  { name: "empty", effort: "", valid: true },
  { name: "high", effort: "high", valid: true, thinking: "high" },
  { name: "mixed case", effort: "HiGh", valid: true, thinking: "high" },
  { name: "unsupported", effort: "banana", valid: false },
  { name: "array high", effort: ["high"], valid: false },
  { name: "empty array", effort: [], valid: false },
  { name: "zero", effort: 0, valid: false },
  { name: "false", effort: false, valid: false },
  { name: "null", effort: null, valid: false },
  { name: "object", effort: { level: "high" }, valid: false },
  { name: "disabled takes precedence", effort: ["high"], enabled: false, valid: true, thinking: "off" },
];
for (const f of cases) test(`HTTP reasoning effort: ${f.name}`, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "effort-"));
  const runs = new RunRegistry(path.join(dir, "runs.json"));
  const admitted: unknown[] = [];
  const api = new ApiChannel({ key: "fixture-key", host: "127.0.0.1", port: 0, agent: "fixture", runs,
    cancel: async () => false, models: async () => ["fixture/model"], defaultModel: () => "fixture/model" });
  await api.start(input => { admitted.push(input); });
  try {
    const response = await fetch(`http://127.0.0.1:${api.address!.port}/v1/runs`, {
      method: "POST", headers: { Authorization: "Bearer fixture-key", "Content-Type": "application/json" },
      body: JSON.stringify({ input: "fixture", model_options: { reasoning: { effort: f.effort, enabled: f.enabled } } }),
    });
    const body = await response.json() as { error?: { code: string } };
    assert.equal(response.status, f.valid ? 202 : 400);
    assert.equal(admitted.length, f.valid ? 1 : 0);
    if (!f.valid) assert.equal(body.error?.code, "invalid_reasoning_effort");
    if (f.valid) assert.equal((admitted[0] as { turn?: { thinking?: string } }).turn?.thinking, f.thinking);
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});
