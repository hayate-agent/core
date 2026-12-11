import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { PartitionedJson } from "../src/partitioned-json.js";
import { heavy } from "./heavy.js";

for (const length of [0, 3, 160000]) {
  test(`partition chunk roundtrip preserves ${length} synthetic values`, length > 10000 ? heavy() : {}, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "chunk-load-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "state.json");
    const document = { version: 1, rows: Array.from({ length }, (_, i) => i % 5 === 0 ? null : i % 5 === 1 ? `row-${i}-😀` : i) };
    await new PartitionedJson(file, { rows: Math.max(2, length) }).save(document);
    assert.deepEqual(await new PartitionedJson(file, { rows: Math.max(2, length) }).load(), document);
  });
}

test("partition load still rejects a chunk exceeding configured size", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chunk-load-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  await new PartitionedJson(file, { rows: 4 }).save({ rows: [1, 2, 3, 4] });
  await assert.rejects(new PartitionedJson(file, { rows: 3 }).load(), /Invalid partition chunk/);
});
