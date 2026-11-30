import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FilesystemSessionProvider } from "../src/sessions.js";

for (const mutation of ["append", "nested", "replace", "after-return", "none"] as const) {
  test(`create snapshots submitted entries: ${mutation}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "session-create-snapshot-"));
    try {
      const provider = new FilesystemSessionProvider(path.join(root, "new-directory"));
      const entries = [{ role: "user", content: [{ text: "original 🧪" }] }];
      const expected = JSON.parse(JSON.stringify(entries));
      const pending = provider.create("conversation", "fixture", entries);
      if (mutation === "append") entries.push({ role: "assistant", content: [{ text: "late" }] });
      if (mutation === "nested") entries[0].content[0].text = "late nested change";
      if (mutation === "replace") entries[0] = { role: "assistant", content: [] };
      const created = await pending;
      if (mutation === "after-return") entries[0].content[0].text = "late after return";
      const reloaded = await new FilesystemSessionProvider(path.join(root, "new-directory")).load(created.id);
      assert.deepEqual(reloaded.entries, expected, "durable checkpoint must match invocation");
      assert.deepEqual(created.entries, expected, "returned checkpoint must match durable checkpoint");
      assert.equal(created.revision, 0);
      assert.equal(created.key, "conversation");
      assert.equal(created.format, "fixture");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
