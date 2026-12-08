import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Dispatcher } from "../src/dispatcher.js";
import { ExecutionStore } from "../src/execution.js";

for (const mode of ["settleIntent", "recovery-adoption"] as const) test(`${mode} retains unresolved worker receipts and prunes resolved receipts`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "worker-evidence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  let store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "request", "work", "direct");
  const claim = await store.claim(task.id);
  const key = `${task.id}:${claim.token}`; const session = `dispatch:${key}`;
  const intent = mode === "settleIntent" ? "step:0" : `turn:${key}`;
  await store.intent(task.id, claim.token!, intent, "unsafe");
  for (const id of ["uncertain", "resolved"]) {
    await store.beginTurn(id, session);
    await store.recordTurnToolDispatch(id, session, "call", "write", {});
    if (id === "resolved") await store.recordTurnToolResult(id, session, "call", "write", "ok", false);
    await store.settleTurn(id, session, { consumed: [], outbox: id === "uncertain" && mode === "recovery-adoption" ? [
      { id: "reply", sessionKey: session, to: { channel: "dispatch", target: key }, text: "done" },
    ] : [] });
  }
  assert.equal(store.turn("uncertain", session)?.toolEvidence?.calls[0]?.state, "unknown");
  if (mode === "settleIntent") await store.settleIntent(task.id, claim.token!, intent, "done", "next");
  store = new ExecutionStore(file); await store.load();
  await store.recover(new Map([["direct", { version: 1, replaySafe: false }]]));
  await store.reconcileSettledTurns(new Set());
  store = new ExecutionStore(file); await store.load();
  assert.equal(store.list().find(row => row.id === task.id)?.settledEffect?.result, "done");
  assert.equal(store.turn("uncertain", session)?.toolEvidence?.calls[0]?.state, "unknown");
  assert.equal(store.turn("resolved", session), undefined);
});

test("dispatcher restart preserves a paused worker's unresolved tool receipt without replay", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paused-worker-evidence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const original = new ExecutionStore(file); await original.load();
  const task = await original.submit("parent", "request", "work", "direct");
  const claim = await original.claim(task.id);
  assert.ok(claim.token);
  const session = `dispatch:${task.id}:${claim.token}`;
  await original.beginTurn("worker", session);
  await original.recordTurnToolDispatch("worker", session, "call", "write", {});
  await original.control(task.id, "pause");
  assert.equal(original.list()[0]?.status, "paused");
  assert.equal(original.turn("worker", session)?.toolEvidence?.calls[0]?.state, "pending");

  const restored = new ExecutionStore(file); await restored.load();
  await restored.reconcileSettledTurns(new Set());
  let workerRuns = 0;
  const dispatcher = new Dispatcher(restored, { name: "direct", version: 1, replaySafe: false,
    execute: async () => { workerRuns++; return "unexpected replay"; },
  }, 1, async () => {}, () => {});
  try {
    await dispatcher.start();
    await dispatcher.activateParent("parent");
    assert.equal(workerRuns, 0);
  } finally {
    await dispatcher.stop();
  }

  const persisted = new ExecutionStore(file); await persisted.load();
  assert.equal(persisted.list()[0]?.status, "paused");
  const calls = persisted.turn("worker", session)?.toolEvidence?.calls;
  assert.deepEqual(calls?.map(({ id, name, state }) => ({ id, name, state })), [
    { id: "call", name: "write", state: "unknown" },
  ]);
});
