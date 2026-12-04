import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiChannel } from "../src/api/server.js";
import { RunRegistry } from "../src/api/runs.js";
import type { Inbound } from "../src/types.js";

const payload = JSON.stringify({ input: "明 😀", instructions: "retain \uFEFF inside text" });
const cases = [
  { name: "ordinary", raw: payload, valid: true },
  { name: "single BOM", raw: "\uFEFF" + payload, valid: true },
  { name: "BOM then JSON whitespace", raw: "\uFEFF \r\n" + payload, valid: true },
  { name: "double BOM", raw: "\uFEFF\uFEFF" + payload, valid: false },
  { name: "whitespace then BOM", raw: " \uFEFF" + payload, valid: false },
  { name: "embedded BOM outside string", raw: '{\uFEFF"input":"hello"}', valid: false },
  { name: "BOM only", raw: "\uFEFF", valid: false },
  { name: "BOM malformed JSON", raw: "\uFEFF{", valid: false },
  { name: "BOM non-object", raw: "\uFEFF[]", valid: false },
  { name: "BOM unicode string value", raw: JSON.stringify({ input: "\uFEFFhello" }), valid: true },
];
for (const f of cases) test(`HTTP JSON BOM: ${f.name}`, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "json-bom-"));
  const runs = new RunRegistry(path.join(dir, "runs.json"));
  const admitted: Inbound[] = [];
  const api = new ApiChannel({ key: "fixture-key", host: "127.0.0.1", port: 0, agent: "fixture", runs,
    cancel: async () => false, models: async () => ["fixture/model"], defaultModel: () => "fixture/model" });
  await api.start(input => { admitted.push(input); });
  try {
    // Raw HTTP bytes, not a client JSON helper that might remove the BOM first.
    const response = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: api.address!.port, path: "/v1/runs", method: "POST",
        headers: { Authorization: "Bearer fixture-key", "Content-Type": "application/json", "Idempotency-Key": "fixture-bom" } }, res => {
        let text = ""; res.setEncoding("utf8"); res.on("data", chunk => { text += chunk; });
        res.on("end", () => { try { resolve({ status: res.statusCode!, body: JSON.parse(text) }); } catch (e) { reject(e); } });
      });
      req.on("error", reject); req.end(Buffer.from(f.raw, "utf8"));
    });
    assert.equal(response.status, f.valid ? 202 : 400);
    assert.equal(admitted.length, f.valid ? 1 : 0);
    if (!f.valid) {
      assert.equal(response.body.error.code, "invalid_json");
      assert.equal(runs.byIdempotencyKey("fixture-bom"), undefined);
    } else {
      const decoded = JSON.parse(f.raw.startsWith("\uFEFF") ? f.raw.slice(1) : f.raw);
      assert.equal(admitted[0]?.text, decoded.input);
      assert.equal(admitted[0]?.turn?.instructions, decoded.instructions);
    }
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});
