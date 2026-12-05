import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskToolEvidenceStore } from "../src/task-tool-evidence.js";

test("evidence is bounded and returned snapshots cannot mutate the store", () => {
  const store = new TaskToolEvidenceStore(), ref = { id: "a", generation: 1 };
  for (let i = 0; i < 25; i++) store.add("s", ref, { name: String(i), error: false, result: "x".repeat(4000) });
  const entries = store.get("s", ref);
  assert.equal(entries.length, 20);
  assert.equal(entries[0].name, "5");
  assert.ok(entries.some(item => item.omitted));
  assert.ok(entries.reduce((n, item) => n + (item.result?.length ?? 0), 0) <= 12000);
  entries.at(-1)!.result = "modified";
  assert.notEqual(store.get("s", ref).at(-1)!.result, "modified");
});
