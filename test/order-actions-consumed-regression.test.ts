import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

test("consumed settled turn retains unresolved action binding after restart", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "order-consumed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  const ref = await store.enrollTask("mem:room1", "task", "Task", "task", "operator");
  let turnId = "";
  let settledWithUnknown = false;
  const settle = store.settleTurn.bind(store);
  store.settleTurn = async (...args) => {
    const result = await settle(...args);
    settledWithUnknown = store.turn(args[0], args[1])?.toolEvidence?.calls.some(call => call.state === "unknown") ?? false;
    return result;
  };
  const h = new Harness({ runtime: new FakeRuntime(() => "ok"), executionStore: store,
    beforeTurn: async input => {
      turnId = input.executionTurnId!;
      await store.recordTurnToolDispatch(turnId, input.sessionKey, "call", "write", {});
    } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  t.after(() => h.stop(0));
  h.enqueue({ ...msg("Task"), id: "task", taskId: "task", taskRef: ref });
  await h.drained();
  assert.ok(turnId);
  assert.ok(settledWithUnknown, "actual harness settlement retained the result-less call as unknown");
  assert.equal(h.pendingInputs().length, 0, "input consumed");
  const reopened = new ExecutionStore(file); await reopened.load();
  await reopened.reconcileSettledTurns(new Set());
  assert.equal(reopened.turn(turnId, "mem:room1")?.toolEvidence?.calls[0]?.state, "unknown");
  const restarted = new Harness({ runtime: new FakeRuntime(), executionStore: reopened });
  t.after(() => restarted.stop(0));
  assert.deepEqual(restarted.orderUnresolvedActions(ref.id), [{ turnId, id: "call", name: "write", state: "unknown" }]);
});
