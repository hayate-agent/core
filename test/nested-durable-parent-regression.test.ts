import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";

test("durable parent covers finished nested calls but retains uncertain effects", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nested-parent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const s = new ExecutionStore(file); await s.load();
  const order = await s.enrollTask("chat:a", "task", "A", "a", "operator");
  await s.beginTurn("turn", "chat:a", undefined, undefined, false, order);
  await s.recordTurnToolDispatch("turn", "chat:a", "parent", "codemode", { code: "..." });
  for (const [id, parent] of [["parent/1", "parent"], ["parent/1/1", "parent/1"], ["parent/2", "parent"]]) {
    await s.recordTurnToolEvent("turn", "chat:a", { phase: "start", callId: id, name: "write", parentToolCallId: parent });
    await s.recordTurnToolDispatch("turn", "chat:a", id!, "write", { id }, parent);
  }
  for (const [id, parent] of [["parent/1/1", "parent/1"], ["parent/1", "parent"]])
    await s.recordTurnToolEvent("turn", "chat:a", { phase: "end", callId: id, name: "write", parentToolCallId: parent });
  await s.recordTurnToolDispatch("turn", "chat:a", "parent/3", "write", { unrelated: true });
  await s.recordTurnToolResult("turn", "chat:a", "parent", "codemode", { content: [] }, false);
  await s.settleTurn("turn", "chat:a", { consumed: [], outbox: [] });
  await s.acknowledgeTurn("turn", "chat:a");
  await s.reconcileSettledTurns(new Set());
  const reopened = new ExecutionStore(file); await reopened.load();
  const calls = reopened.turn("turn", "chat:a")!.toolEvidence!.calls;
  assert.deepEqual(calls.map(c => [c.id, c.state]), [["parent", "settled"], ["parent/1", "settled"], ["parent/1/1", "settled"], ["parent/2", "unknown"], ["parent/3", "unknown"]]);
  assert.deepEqual(calls.find(c => c.id === "parent/2")!.input, { id: "parent/2" });
  assert.deepEqual(reopened.unresolvedOrderActions(order.id).map(c => c.id), ["parent/2", "parent/3"]);
});

test("finished nested call remains unknown if parent has no durable result", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nested-lost-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const s = new ExecutionStore(path.join(dir, "ledger.json")); await s.load();
  await s.beginTurn("turn", "chat:a");
  await s.recordTurnToolDispatch("turn", "chat:a", "p", "codemode", {});
  await s.recordTurnToolDispatch("turn", "chat:a", "p/1", "write", { value: 1 }, "p");
  await s.recordTurnToolEvent("turn", "chat:a", { phase: "end", callId: "p/1", name: "write", parentToolCallId: "p" });
  await s.settleTurn("turn", "chat:a", { consumed: [], outbox: [] });
  assert.deepEqual(s.turn("turn", "chat:a")!.toolEvidence!.calls.map(c => c.state), ["unknown", "unknown"]);
});
