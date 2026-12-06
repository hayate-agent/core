import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";

test("reconciliation retains unresolved bound calls, excludes workers, and prunes resolved turns", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "action-boundary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const s = new ExecutionStore(file); await s.load();
  const a = await s.enrollTask("chat:a", "task-a", "A", "a", "operator");
  const b = await s.enrollTask("chat:b", "task-b", "B", "b", "operator");
  for (const [id, session, ref] of [["a", "chat:a", a], ["b", "chat:b", b], ["worker", "dispatch:x", a], ["worker-done", "dispatch:y", a], ["done", "chat:a", a]] as const) {
    await s.beginTurn(id, session, undefined, undefined, false, ref);
    await s.recordTurnToolDispatch(id, session, "call", "write", { token: "SECRET" });
    if (id === "done" || id === "worker-done") await s.recordTurnToolResult(id, session, "call", "write", "SECRET-RESULT", false);
    await s.settleTurn(id, session, { consumed: [], outbox: [] });
    await s.acknowledgeTurn(id, session);
  }
  await s.beginTurn("worker-pending", "dispatch:z");
  await s.recordTurnToolDispatch("worker-pending", "dispatch:z", "call", "write", {});
  await s.recover(new Map());
  assert.ok(s.turn("worker", "dispatch:x"));
  assert.ok(s.turn("worker-pending", "dispatch:z"));
  assert.equal(s.turn("worker-done", "dispatch:y"), undefined);
  await s.reconcileSettledTurns(new Set());
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.equal(reopened.turn("worker", "dispatch:x")?.toolEvidence?.calls[0]?.state, "unknown");
  assert.equal(reopened.turn("worker-pending", "dispatch:z")?.toolEvidence?.calls[0]?.state, "unknown");
  assert.deepEqual(reopened.unresolvedOrderActions(a.id), [{ turnId: "a", id: "call", name: "write", state: "unknown" }]);
  assert.deepEqual(reopened.unresolvedOrderActions(b.id), [{ turnId: "b", id: "call", name: "write", state: "unknown" }]);
  assert.equal(reopened.turn("done", "chat:a"), undefined);
  assert.doesNotMatch(JSON.stringify(reopened.unresolvedOrderActions(a.id)), /SECRET/);
  await assert.rejects(reopened.beginTurn("a", "chat:a", undefined, undefined, false, b), /identity conflict/i);
});
