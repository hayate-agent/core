import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemSessionProvider } from "../src/sessions.js";

test("a corrupt session file of another conversation does not break listing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sess-"));
  const p = new FilesystemSessionProvider(root);
  const mine = await p.create("mine", "pi", [{ a: 1 }]);
  await writeFile(path.join(root, "00000000-0000-0000-0000-000000000000.json"), "{truncated");
  const other = await p.create("other", "pi", []);
  const list = await p.list("mine");
  assert.deepEqual(list.map(s => s.id), [mine.id]);
  assert.equal((await p.list("other")).length, 1);
  assert.equal(other.key, "other");
});
