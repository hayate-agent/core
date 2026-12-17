import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";

async function open(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-batch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  return { store, file };
}

test("concurrent admissions share one write, rejecting a conflict without losing siblings", async t => {
  const { store, file } = await open(t);
  const writes = t.mock.method(store["storage"], "save");
  const outcomes = await Promise.allSettled([
    store.beginTurn("one", "a"), store.beginTurn("one", "b"), store.beginTurn("two", "b"),
  ]);
  assert.deepEqual(outcomes.map(o => o.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.equal(writes.mock.callCount(), 1);
  const cold = new ExecutionStore(file); await cold.load();
  assert.equal(cold.turn("one", "a")?.preEffect, true);
  assert.equal(cold.turn("two", "b")?.preEffect, true);
});

test("dependency failure waits for parallel task staging before a retry", async t => {
  const { store, file } = await open(t);
  const tasks = store["taskBooks"], dependencies = store["dependencies"];
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const stage = tasks.stage.bind(tasks);
  t.mock.method(tasks, "stage", async (book: Parameters<typeof stage>[0]) => {
    entered.resolve(); await release.promise; return stage(book);
  }, { times: 1 });
  const attempts = t.mock.method(dependencies, "stage", async () => { throw Error("disk fault"); }, { times: 1 });
  const failure = assert.rejects(store.enrollTask("a", "one", "old", "one", "operator"), /disk fault/);
  await entered.promise;
  const retry = store.enrollTask("b", "two", "new", "two", "operator");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts.mock.callCount(), 1);
  release.resolve(); await failure; await retry;
  const cold = new ExecutionStore(file); await cold.load();
  assert.deepEqual(cold.tasks().map(t => t.original), ["new"]);
});

test("concurrent turn evidence of several sessions commits together and survives restart", async t => {
  const { store, file } = await open(t);
  for (const s of ["a", "b", "c"]) await store.beginTurn(`t-${s}`, `chat:${s}`);
  await Promise.all(["a", "b", "c"].flatMap(s => [0, 1, 2].map(async i => {
    await store.recordTurnToolDispatch(`t-${s}`, `chat:${s}`, `c${i}`, "read", { i });
    await store.recordTurnToolResult(`t-${s}`, `chat:${s}`, `c${i}`, "read", { content: [i] }, false);
  })));
  const reopened = new ExecutionStore(file); await reopened.load();
  for (const s of ["a", "b", "c"])
    assert.deepEqual(reopened.turn(`t-${s}`, `chat:${s}`)!.toolEvidence!.calls.map(c => `${c.id}:${c.state}`).sort(), ["c0:settled", "c1:settled", "c2:settled"]);
});

test("a failing turn mutation rejects alone and leaves its row unchanged", async t => {
  const { store, file } = await open(t);
  await store.beginTurn("t-a", "chat:a"); await store.beginTurn("t-b", "chat:b");
  await store.recordTurnToolDispatch("t-a", "chat:a", "x", "read", { v: 1 });
  const results = await Promise.allSettled([
    store.recordTurnToolDispatch("t-b", "chat:b", "y", "read", { v: 2 }),
    store.recordTurnToolResult("t-a", "chat:a", "x", "wrong-name", { content: [] }, false), // identity conflict
    store.recordTurnToolDispatch("t-a", "chat:a", "z", "read", { v: 3 }),
    store.recordTurnToolDispatch("missing", "chat:a", "q", "read", {}),
  ]);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected", "fulfilled", "rejected"]);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("t-a", "chat:a")!.toolEvidence!.calls.map(c => `${c.id}:${c.state}`), ["x:pending", "z:pending"]);
  assert.deepEqual(reopened.turn("t-b", "chat:b")!.toolEvidence!.calls.map(c => c.id), ["y"]);
});

test("a general mutation between turn mutations keeps exact queue order", async t => {
  const { store } = await open(t);
  await store.beginTurn("t-a", "chat:a");
  const order: string[] = [];
  const first = store.recordTurnToolDispatch("t-a", "chat:a", "c1", "read", {}).then(() => order.push("dispatch"));
  const settle = store.settleTurn("t-a", "chat:a", { consumed: [], outbox: [] }).then(() => order.push("settle"));
  const late = store.recordTurnToolDispatch("t-a", "chat:a", "c2", "read", {}).then(() => order.push("late"), () => order.push("late-rejected"));
  await Promise.all([first, settle, late]);
  assert.deepEqual(order, ["dispatch", "settle", "late-rejected"], "a turn write after settlement must not overtake it");
});

test("stopTurn for an unknown turn records a stopped marker row", async t => {
  const { store, file } = await open(t);
  await store.stopTurn("t-new", "chat:a");
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.equal(reopened.turn("t-new", "chat:a")!.stopped, true);
});

test("concurrent turn mutations share one storage write; a failed batch commit rejects callers and drain", async t => {
  const { store } = await open(t);
  for (const s of ["a", "b", "c"]) await store.beginTurn(`t-${s}`, `chat:${s}`);
  const storage = (store as unknown as { storage: { save(document: unknown, publishUnchanged?: boolean): Promise<void> } }).storage;
  const save = storage.save.bind(storage);
  let writes = 0;
  storage.save = async (document, publishUnchanged) => { writes++; return save(document, publishUnchanged); };
  await Promise.all(["a", "b", "c"].map(s => store.recordTurnToolDispatch(`t-${s}`, `chat:${s}`, "c1", "read", {})));
  assert.equal(writes, 1, "three sessions' tool records commit in one write");
  storage.save = async () => { writes++; throw Object.assign(Error("disk full"), { rolledBack: true }); };
  const results = await Promise.allSettled(["a", "b"].map(s => store.recordTurnToolDispatch(`t-${s}`, `chat:${s}`, "c2", "read", {})));
  assert.deepEqual(results.map(r => r.status), ["rejected", "rejected"]);
  await assert.rejects(store.drain(), /disk full/);
  storage.save = save;
  assert.deepEqual(store.turn("t-a", "chat:a")!.toolEvidence!.calls.map(c => c.id), ["c1"], "failed batch is not visible");
});
