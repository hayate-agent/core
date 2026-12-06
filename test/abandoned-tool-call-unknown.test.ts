import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";

async function store(t: test.TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "abandoned-call-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const s = new ExecutionStore(file); await s.load();
  return { s, file };
}

test("settling a turn turns calls without a durable result into retained unknown evidence", async t => {
  const { s, file } = await store(t);
  const order = await s.enrollTask("chat:a", "task-a", "A", "a", "operator");
  await s.beginTurn("turn", "chat:a", undefined, undefined, false, order);
  await s.recordTurnToolDispatch("turn", "chat:a", "lost", "write", { path: "x" });
  await s.recordTurnToolDispatch("turn", "chat:a", "done", "write", { path: "y" });
  await s.recordTurnToolResult("turn", "chat:a", "done", "write", { content: [] }, false);
  await s.recordTurnToolEvent("turn", "chat:a", { phase: "start", callId: "observed", name: "read" });
  await s.settleTurn("turn", "chat:a", { consumed: [], outbox: [] });
  // No late result can be persisted for a settled turn; nothing is pending anymore.
  await assert.rejects(s.recordTurnToolResult("turn", "chat:a", "lost", "write", { content: [] }, false), /Unknown running turn/);
  await s.acknowledgeTurn("turn", "chat:a");
  await s.reconcileSettledTurns(new Set());
  const reopened = new ExecutionStore(file); await reopened.load();
  const calls = reopened.turn("turn", "chat:a")!.toolEvidence!.calls;
  assert.deepEqual(calls.map(call => [call.id, call.state]), [["lost", "unknown"], ["done", "settled"], ["observed", "unknown"]]);
  // Exact dispatched input is retained, no result is invented, no dispatch claim survives.
  assert.deepEqual(calls[0]!.input, { path: "x" });
  assert.equal(calls[0]!.result, undefined);
  assert.equal(calls.some(call => call.awaitingDispatch !== undefined), false);
  assert.deepEqual(reopened.unresolvedOrderActions(order.id), [
    { turnId: "turn", id: "lost", name: "write", state: "unknown" },
    { turnId: "turn", id: "observed", name: "read", state: "unknown" },
  ]);
});

test("interrupted settlement after a dispatched call settles once, never retries, and records unknown", async t => {
  const { s } = await store(t);
  await s.beginTurn("turn", "chat:a");
  await s.markTurnEffectsBegun("turn", "chat:a");
  await s.recordTurnToolDispatch("turn", "chat:a", "c1", "bash", { command: "deploy" });
  assert.equal(await s.resolveInterruptedTurn("turn", "chat:a", 3, { consumed: [], outbox: [] }), "settled");
  const turn = s.turn("turn", "chat:a")!;
  assert.equal(turn.state, "settled");
  assert.equal(turn.preEffectRetries, undefined);
  assert.deepEqual(turn.toolEvidence!.calls, [{ id: "c1", name: "bash", state: "unknown", input: { command: "deploy" } }]);
});

test("restart reconciliation marks a previous process's pending calls unknown without deleting the running turn", async t => {
  const { s, file } = await store(t);
  await s.beginTurn("turn", "chat:a");
  await s.recordTurnToolEvent("turn", "chat:a", { phase: "start", callId: "c1", name: "write" });
  await s.recordTurnToolDispatch("turn", "chat:a", "c1", "write", { a: 1 });
  await s.recordTurnToolDispatch("turn", "chat:a", "c2", "read", { b: 2 });
  await s.recordTurnToolResult("turn", "chat:a", "c2", "read", { content: [] }, false);
  // Crash: the new process reconciles before any pump runs.
  const restarted = new ExecutionStore(file); await restarted.load();
  await restarted.reconcileSettledTurns(new Set(["turn"]));
  const turn = restarted.turn("turn", "chat:a")!;
  assert.equal(turn.state, "running");
  assert.deepEqual(turn.toolEvidence!.calls.map(call => [call.id, call.state]), [["c1", "unknown"], ["c2", "settled"]]);
  assert.deepEqual(turn.toolEvidence!.calls[0]!.input, { a: 1 });
  assert.equal(turn.toolEvidence!.calls[0]!.awaitingDispatch, undefined);
  // The old call can no longer receive a result or be re-dispatched under its ID.
  await assert.rejects(restarted.recordTurnToolResult("turn", "chat:a", "c1", "write", { content: [] }, false), /Conflicting tool result identity/);
  await assert.rejects(restarted.recordTurnToolDispatch("turn", "chat:a", "c1", "write", { a: 1 }), /Conflicting tool identity/);
  // Retained even when the input is no longer pending in the inbox.
  await restarted.reconcileSettledTurns(new Set());
  assert.equal(restarted.turn("turn", "chat:a")!.toolEvidence!.calls[0]!.state, "unknown");
});
