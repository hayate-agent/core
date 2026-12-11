import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PartitionedJson } from "../src/partitioned-json.js";

for (const name of ["rows", "__proto__", "constructor", "toString"]) {
  for (const present of [true, false]) {
    test(`collection ${name}: ${present ? "present" : "absent"}`, async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "partition-keys-"));
      try {
        const file = path.join(dir, "state.json");
        const arrays = Object.fromEntries([[name, 2]]);
        const document = present ? Object.fromEntries([[name, [{ id: "a" }, null, 3]], ["version", 1]]) : { version: 1 };
        await new PartitionedJson(file, arrays).save(document);
        const actual = await new PartitionedJson(file, arrays).load();
        assert.deepEqual(actual, document);
        assert.equal(Object.hasOwn(actual!, name), present);
        assert.equal(Object.getPrototypeOf(actual), Object.prototype);
        assert.equal(Object.getPrototypeOf(document), Object.prototype);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }
}
