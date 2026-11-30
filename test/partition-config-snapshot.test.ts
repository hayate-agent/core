import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { PartitionedJson } from "../src/partitioned-json.js";

for (const mutation of ["none", "change", "add", "delete"] as const) {
  test(`partition configuration remains stable after caller ${mutation}`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "partition-config-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "state.json");
    const config: Record<string, number> = { rows: 1 };
    const store = new PartitionedJson(file, config);
    if (mutation === "change") config.rows = 2;
    if (mutation === "add") config.extra = 1;
    if (mutation === "delete") delete config.rows;
    const document = { version: 1, rows: [{ id: "a" }, { id: "b" }], extra: ["header"] };
    await store.save(document);
    const index = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(Object.keys(index.collections), ["rows"]);
    assert.equal(index.collections.rows.length, 2);
    assert.deepEqual(index.document.extra, ["header"]);
    assert.deepEqual(await new PartitionedJson(file, { rows: 1 }).load(), document);
  });
}
