import test from "node:test";
import assert from "node:assert/strict";
import { FileMemoryStore } from "../src/memory-worker.js";
import { memoryConfig } from "../src/memory.js";

for (const scenario of ["first", "last", "ready", "disabled", "error", "empty"] as const) {
  test(`memory status lazy row traversal: ${scenario}`, async () => {
    const store = new FileMemoryStore("/unused-status-fixture", memoryConfig(scenario === "disabled" ? {} : { embedding: { url: "http://127.0.0.1:1", model: "fixture", dimensions: 2 } }));
    const internal = store as any;
    const model = scenario === "disabled" ? "unused" : internal.modelKey();
    const count = scenario === "empty" ? 0 : 1000;
    for (let i = 0; i < count; i++) internal.rows.set(String(i), { vector: [1, 0], model: (scenario === "first" && i === 0) || (scenario === "last" && i === 999) ? "other" : model });
    internal.semanticError = scenario === "error";
    let yields = 0;
    const original = internal.rows.values.bind(internal.rows);
    internal.rows.values = function* () { for (const row of original()) { yields++; yield row; } };
    const result = await store.status();
    const expected = scenario === "disabled" ? "disabled" : ["first", "last", "error"].includes(scenario) ? "degraded" : "ready";
    assert.equal(result.semantic, expected);
    assert.equal(result.entries, count);
    assert.equal(result.indexed, count);
    const expectedYields = scenario === "first" ? 1 : ["disabled", "error", "empty"].includes(scenario) ? 0 : count;
    console.log(JSON.stringify({ scenario, semantic: result.semantic, yields, expectedYields }));
    assert.equal(yields, expectedYields);
  });
}
