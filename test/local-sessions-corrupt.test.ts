import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { LocalSessions } from "../src/local-sessions.js";

test("a truncated local session metadata file does not hide the other sessions", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "harness-sessions-corrupt-"));
  const store = await LocalSessions.open(home, home);
  try {
    const good = await store.create("Good");
    const bad = await store.create("Bad");
    await writeFile(path.join(home, "local-sessions", `${bad.key}.json`), '{"id":"');
    assert.deepEqual((await store.list()).map(s => s.id), [good.id]);
  } finally { await store.release(); await rm(home, { recursive: true, force: true }); }
});
