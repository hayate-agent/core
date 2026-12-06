import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Harness } from "../src/harness.js";
import { ExecutionStore } from "../src/execution.js";
import { FakeRuntime, MemoryChannel } from "./fakes.js";

for (const restart of [false, true]) test(`completed host result is reconciled while sibling runs (restart=${restart})`, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "host-sibling-"));
  const file = path.join(home, "executions.json");
  let store = new ExecutionStore(file); await store.load();
  const dependency = { taskId: "development", original: "Implement and publish the fix", depth: 2 };
  const finished = await store.submit("mem:room1", "finished", "implement UI", "direct", 1, dependency);
  const active = await store.submit("mem:room1", "active", "implement core", "direct", 1, dependency);
  const ready = await store.submit("mem:room1", "queued", "review implementation", "direct", 1, dependency);
  const firstClaim = await store.claim(finished.id);
  const sibling = await store.claim(active.id);
  await store.intent(active.id, sibling.token!, "active-effect", "unsafe");
  await store.complete(finished.id, firstClaim.token!, "UI implementation retained");
  if (restart) { store = new ExecutionStore(file); await store.load(); }
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const h = new Harness({ runtime, executionStore: store, tickMs: 60000,
    hostEventAllowed: input => store.list(input.sessionKey).some(e => e.id === input.hostEvent?.executionId && e.status === "completed"),
    completionCheck: async () => ({ state: "waiting" }), log: text => logs.push(text) });
  h.onStateChange = async () => {}; h.addChannel(new MemoryChannel());
  t.after(async () => { await h.stop(0); await rm(home, { recursive: true, force: true }); });
  h.restoreSessions([{ key: "mem:room1", task: { id: dependency.taskId, original: dependency.original,
    state: "active", depth: 2, next: "Reconcile UI and core" } }]);
  runtime.answer = async (_text, key) => {
    assert.equal(store.list().find(e => e.id === active.id)!.token, sibling.token,
      "running sibling remains independently owned");
    assert.equal(store.parentTakeoverActive(store.list().find(e => e.id === ready.id)!), true);
    await assert.rejects(store.claim(ready.id), /Parent is executing/,
      "inactive sibling cannot race productive result reconciliation");
    h.planContinuation(key, { state: "waiting" });
    return "UI result reconciled; core still owns its work";
  };
  const input = { id: "receipt", executionTurnId: "receipt-turn", source: "host" as const,
    sessionKey: "mem:room1", text: "UI implementation retained", hostEvent: { executionId: finished.id } };
  if (restart) {
    // The durable pre-effect marker proves the restored receipt never reached
    // hooks/inference; a missing ledger record is deliberately not replayable.
    await store.beginTurn(input.executionTurnId, input.sessionKey, undefined, dependency.taskId, true);
    h.restorePending([{ ...input, taskId: dependency.taskId, started: true }]); h.releaseRestored();
  } else await h.accept(input);
  await h.waitForSessionIdle("mem:room1");
  assert.deepEqual(runtime.sessions.get("mem:room1")?.prompts, [input.text], logs.join("\n"));
  assert.equal(h.pendingInputs().length, 0, "host receipt must not spin in the inbox");
  const unchanged = store.list().find(e => e.id === active.id)!;
  assert.equal(unchanged.status, "running"); assert.equal(unchanged.token, sibling.token);
  assert.equal(unchanged.intent?.key, "active-effect", "no cancellation, takeover or effect replay");
  assert.equal(store.parentTakeoverActive(store.list().find(e => e.id === ready.id)!), false,
    "result settlement releases the inactive sibling fence");
  assert.equal(logs.some(text => text.includes("Worker currently executing")), false);
  await h.tick(); await h.waitForSessionIdle("mem:room1");
  assert.equal(runtime.sessions.get("mem:room1")?.prompts.length, 1, "no productive parent continuation while sibling runs");
  await assert.rejects(store.beginTurn("productive", "mem:room1", undefined, dependency.taskId), /Worker currently executing/,
    "productive takeover retains its mutual-exclusion fence");
});
