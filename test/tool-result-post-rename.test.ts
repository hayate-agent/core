import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { writeFileDurable } from "../src/durable.js";

test("uncertain result publication fences stale ledger until restart", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-result-rename-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file);
  await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "tool", { a: 1 });
  const storage = (store as any).storage;
  storage.write = async (target: string, data: string, mode: number, before: undefined, sync: (dir: string) => Promise<void>, published: () => void) => {
    if (target !== file) return writeFileDurable(target, data, mode, before, sync, published);
    return writeFileDurable(target, data, mode, before, async () => { throw Error("directory fsync failed"); }, published);
  };
  await assert.rejects(store.recordTurnToolResult("turn", "main", "call", "tool", ["done"], false), /directory fsync failed/);
  assert.equal(store.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "pending");
  await assert.rejects(store.recordTurnToolResult("turn", "main", "call", "tool", ["done"], false), /publication uncertain/);
  const reopened = new ExecutionStore(file);
  await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence?.calls[0]?.result, { content: ["done"], isError: false });
});
