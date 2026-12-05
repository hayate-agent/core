import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiChannel } from "../src/api/server.js";
import { RunRegistry } from "../src/api/runs.js";

const fixtures = [
  { name: "omitted", body: {}, valid: true },
  ...["", "  ", "Answer briefly", "明 😀"].map(instructions => ({ name: `string ${JSON.stringify(instructions)}`, body: { instructions }, valid: true })),
  ...[null, false, 0, [], {}, true].map(instructions => ({ name: `invalid ${JSON.stringify(instructions)}`, body: { instructions }, valid: false })),
];
for (const f of fixtures) test(`HTTP instructions: ${f.name}`, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "instructions-"));
  const admitted: unknown[] = [];
  const api = new ApiChannel({ key: "fixture-key", host: "127.0.0.1", port: 0, agent: "fixture",
    runs: new RunRegistry(path.join(dir, "runs.json")), cancel: async () => false,
    models: async () => ["fixture/model"], defaultModel: () => "fixture/model" });
  await api.start(input => { admitted.push(input.turn?.instructions); });
  try {
    const url = `http://127.0.0.1:${api.address!.port}/v1/runs`;
    const send = (body: object, key = "fixture-key") => fetch(url, { method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ input: "hello", ...body }) });
    const unauthorized = await send(f.body, "wrong");
    assert.equal(unauthorized.status, 401);
    await unauthorized.arrayBuffer();
    assert.equal(admitted.length, 0);
    const response = await send(f.body);
    const body = await response.json() as { error?: { code: string } };
    assert.equal(response.status, f.valid ? 202 : 400);
    if (!f.valid) assert.equal(body.error?.code, "invalid_request");
    const value = (f.body as { instructions?: unknown }).instructions;
    assert.deepEqual(admitted, f.valid ? [typeof value === "string" && value.trim() ? value : undefined] : []);
    const recovery = await send({ instructions: "next valid request" });
    assert.equal(recovery.status, 202);
    await recovery.arrayBuffer();
    assert.equal(admitted.at(-1), "next valid request");
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});
