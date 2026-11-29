import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiChannel } from "../src/api/server.js";
import { RunRegistry } from "../src/api/runs.js";

const cases: { name: string; input: unknown; text?: string }[] = [
  { name: "plain string", input: "hello", text: "hello" },
  { name: "message string", input: [{ role: "user", content: "hello" }], text: "hello" },
  { name: "multipart strings", input: [{ role: "user", content: [{ text: "hel" }, { text: "lo" }] }], text: "hello" },
  { name: "null text", input: [{ role: "user", content: [{ text: null }] }] },
  { name: "number text", input: [{ role: "user", content: [{ text: 42 }] }] },
  { name: "boolean text", input: [{ role: "user", content: [{ text: false }] }] },
  { name: "object text", input: [{ role: "user", content: [{ text: { instruction: "not text" } }] }] },
  { name: "array text", input: [{ role: "user", content: [{ text: ["not", "text"] }] }] },
  { name: "mixed values", input: [{ role: "user", content: [{ text: "hello" }, { text: null }, { text: 42 }, { text: { a: 1 } }] }], text: "hello" },
  { name: "unsupported parts", input: [{ role: "user", content: [null, 5, { image_url: "fixture" }, { text: "明 😀" }] }], text: "明 😀" },
  { name: "last user", input: [{ role: "user", content: "old" }, { role: "user", content: [{ text: "new" }] }, { role: "assistant", content: "ignore" }], text: "new" },
  { name: "empty text", input: [{ role: "user", content: [{ text: "  " }] }] },
];
for (const f of cases) test(`HTTP message text: ${f.name}`, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "msg-text-"));
  const runs = new RunRegistry(path.join(dir, "runs.json"));
  const admitted: string[] = [];
  const api = new ApiChannel({ key: "fixture-key", host: "127.0.0.1", port: 0, agent: "fixture", runs,
    cancel: async () => false, models: async () => ["fixture/model"], defaultModel: () => "fixture/model" });
  await api.start(input => { admitted.push(input.text); });
  try {
    const response = await fetch(`http://127.0.0.1:${api.address!.port}/v1/runs`, {
      method: "POST", headers: { Authorization: "Bearer fixture-key", "Content-Type": "application/json" },
      body: JSON.stringify({ input: f.input }),
    });
    const body = await response.json() as { error?: { code: string } };
    assert.equal(response.status, f.text === undefined ? 400 : 202);
    assert.deepEqual(admitted, f.text === undefined ? [] : [f.text]);
    if (f.text === undefined) assert.equal(body.error?.code, "invalid_request");
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});
