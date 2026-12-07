import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { legacyHistoryConversationKeys } from "../src/history-conversation-catalog.js";
import { migrateSingleOperatorHistory, reserveHistoryDirectory, historyDirectoryKey } from "../src/history-ownership.js";
import { ExecutionContexts } from "../src/execution-contexts.js";
import { LocalSessions } from "../src/local-sessions.js";
import { StateStore, type PersistedState } from "../src/state.js";

async function fixture(t: any) {
  const home = await mkdtemp(path.join(os.tmpdir(), "history-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}
const state = (): PersistedState => ({ version: 1, paused: false, busyMode: "queue", sessions: [{ key: "matrix:room" }],
  pending: [{ source: "api", sessionKey: "queued:room", text: "not identity evidence" }] });

test("host catalog reconciles both state encodings, contexts and all local workspaces before writers", async t => {
  const home = await fixture(t), local = await LocalSessions.open(home, home), row = await local.create();
  t.after(() => local.release());
  const context = new ExecutionContexts(path.join(home, "execution-contexts.json"), home);
  await context.bind("dispatch:old:worker", { cwd: home });
  const loaded = new ExecutionContexts(path.join(home, "execution-contexts.json"), home); await loaded.load();
  assert.deepEqual(loaded.keys(), ["dispatch:old:worker"]);
  const file = path.join(home, "state.json"), store = new StateStore(file);
  await writeFile(file, JSON.stringify(state()));
  const v1 = await store.load(); await store.save(v1!);
  assert.equal(JSON.parse(await readFile(file, "utf8")).version, 2);
  const v2 = await new StateStore(file).load();
  for (const saved of [v1, v2]) {
    const keys = await legacyHistoryConversationKeys(home, saved, loaded.keys(), ["manual:confirmed"]);
    assert.deepEqual(new Set(keys), new Set(["matrix:room", "queued:room", "dispatch:old:worker", "manual:confirmed", row.key]));
  }
  const root = path.join(home, "sessions"), key = "dispatch:old:worker", dir = path.join(root, historyDirectoryKey(key));
  await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, "old.jsonl"), "original\n");
  const identity = { agent: "test", operator: "karsten" };
  const keys = await legacyHistoryConversationKeys(home, v2, loaded.keys());
  await migrateSingleOperatorHistory(root, identity, keys);
  assert.equal(await reserveHistoryDirectory(root, key, identity), dir);
  await assert.rejects(reserveHistoryDirectory(root, historyDirectoryKey(key), identity), /another conversation/);
  assert.equal(await readFile(path.join(dir, "old.jsonl"), "utf8"), "original\n");
  assert.deepEqual(await migrateSingleOperatorHistory(root, identity, keys), { adopted: 0, conflicts: 0 });
});

test("catalog never guesses from history directories or follows local metadata symlinks", async t => {
  const home = await fixture(t), root = path.join(home, "sessions");
  await mkdir(path.join(root, "matrix_unknown"), { recursive: true });
  await mkdir(path.join(home, "local-sessions"));
  await writeFile(path.join(home, "untrusted.json"), JSON.stringify({ key: "forged:owner" }));
  await symlink(path.join(home, "untrusted.json"), path.join(home, "local-sessions", "local-forged.json"));
  assert.deepEqual(await legacyHistoryConversationKeys(home, undefined, []), []);
  await assert.rejects(migrateSingleOperatorHistory(root, { agent: "a", operator: "b" }, ["matrix:unknown", "matrix_unknown"]), /Ambiguous/);
});

test("invalid local catalog provenance and invalid host keys fail closed", async t => {
  const home = await fixture(t); await mkdir(path.join(home, "local-sessions"));
  const file = path.join(home, "local-sessions", "local-forged.json");
  await writeFile(file, JSON.stringify({ workspace: home, id: "00000000-0000-0000-0000-000000000000", key: "forged" }));
  await assert.rejects(legacyHistoryConversationKeys(home, undefined, []), /Invalid local conversation/);
  await rm(file);
  await assert.rejects(legacyHistoryConversationKeys(home, undefined, [""]), /Invalid host conversation key/);
});
