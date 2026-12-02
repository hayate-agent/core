import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness } from "../src/harness.js";
import { apiRunAlive } from "../src/api/runs.js";
import type { Address, Channel, SendMeta } from "../src/types.js";
import { FakeRuntime } from "./fakes.js";

class ApiFake implements Channel {
  readonly name = "api";
  sent: Array<{ to: Address; text: string; meta?: SendMeta }> = [];
  async start(): Promise<void> {}
  async send(to: Address, text: string, meta?: SendMeta): Promise<void> { this.sent.push({ to, text, meta }); }
  async stop(): Promise<void> {}
}

// Hayate has no caller-specific run windows (the former Paperclip heartbeat hold is removed):
// an API run ends with its turn's answer, also when the turn delegated work.
test("an API run ends with its answer; no caller run window is attached to the task", async t => {
  const runtime = new FakeRuntime(() => "Arbeit läuft im Hintergrund.");
  const h = new Harness({ runtime }); const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  await h.accept({ id: "api:run_1", source: "api", sessionKey: "api:caller", text: "Mach etwas", replyTo: { channel: "api", target: "run_1" } });
  await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.text]), [["run_1", "Arbeit läuft im Hintergrund."]]);
  for (const task of h.sessions.get("api:caller")!.tasks ?? []) for (const key of Object.keys(task)) assert.doesNotMatch(key, /^apiRun|^apiHold/);
});

test("an answer still held by an older version's API run window is delivered after upgrade, window fields dropped", async t => {
  const h = new Harness({ runtime: new FakeRuntime(() => "unused") }); const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const entry = { id: "held-1", sessionKey: "api:caller", to: { channel: "api", target: "run_9" }, text: "Ergebnis aus altem Lauf" };
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "t1", original: "x", state: "waiting", depth: 0,
    apiHold: { deadline: 1, entry }, apiRunDeadline: 1, apiRunId: "run_9", apiRevoking: true } as never] }]);
  h.restoreOutbox([entry as never]); // also persisted in the global outbox: delivered once, not twice
  h.releaseRestored(); await h.tick(); await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.text]), [["run_9", "Ergebnis aus altem Lauf"]]);
  const task = h.sessions.get("api:caller")!.tasks!.find(item => item.id === "t1")! as unknown as Record<string, unknown>;
  for (const key of ["apiHold", "apiRunDeadline", "apiRunId", "apiRevoking"]) assert.equal(key in task, false, key);
});

// Review P1: a held answer that existed only on the task (not in the saved outbox) must keep its run
// alive at startup; otherwise reconciliation marks the run interrupted and the answer is discarded.
test("a migrated held answer keeps its run alive at startup reconciliation", async t => {
  const h = new Harness({ runtime: new FakeRuntime(() => "unused") }); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const entry = { id: "held-only", sessionKey: "api:caller", to: { channel: "api", target: "run_7" }, text: "nur am Task gehalten" };
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "t1", original: "x", state: "waiting", depth: 0, apiHold: { deadline: 1, entry } } as never] }]);
  const alive = apiRunAlive([], h.outboxEntries());
  assert.equal(alive({ run_id: "run_7", input_id: "api:run_7" } as never), true);
  assert.equal(alive({ run_id: "run_other", input_id: "api:run_other" } as never), false);
});

// Review P1: an older version persisted `apiStop` before revoking; a crash at that boundary must not
// let the stopped work resume after upgrade.
test("a stop persisted by an older version's API run fence is completed after upgrade", async t => {
  const stoppedTurns: string[] = []; const cancelled: string[] = [];
  const store = { stopTurn: async (turn: string) => { stoppedTurns.push(turn); }, cancelTask: async (_key: string, taskId: string) => { cancelled.push(taskId); } };
  const runtime = new FakeRuntime(() => "darf nicht laufen");
  const h = new Harness({ runtime, executionStore: store as never }); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_5", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiStop: { id: "stop-1", text: "stop", taskId: "api:run_5", executionTurnId: "turn-5" } } as never] }]);
  h.restorePending([{ id: "cont-1", source: "cron", sessionKey: "api:caller", text: "weiter", taskId: "api:run_5", continuationDepth: 1 } as never]);
  await h.reconcileStoppedTasks();
  const task = h.sessions.get("api:caller")!.tasks!.find(item => item.id === "api:run_5")! as unknown as Record<string, unknown>;
  assert.equal(task.state, "stopped");
  for (const key of ["apiStop", "apiRevoking"]) assert.equal(key in task, false, key);
  assert.deepEqual(h.sessions.get("api:caller")!.queue.map(input => input.id), [], "the stopped task's continuation is not restored");
  assert.deepEqual(stoppedTurns, ["turn-5"]);
  assert.deepEqual(cancelled, ["api:run_5"]);
});

test("a held answer under a persisted stop ends its run cancelled, not completed", async t => {
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: { stopTurn: async () => {}, cancelTask: async () => {} } as never });
  const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const entry = { id: "held-s", sessionKey: "api:caller", to: { channel: "api", target: "run_6" }, text: "Erfolg (veraltet)" };
  const deferred = { id: "held-d", sessionKey: "api:caller", to: { channel: "api", target: "run_8" }, text: "Folgeantwort" };
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_6", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiHold: { deadline: 1, entry }, apiDeferred: [deferred], apiStop: { id: "stop-6", text: "stop", taskId: "api:run_6" } } as never] }]);
  h.restoreOutbox([entry as never]);
  await h.reconcileStoppedTasks(); h.releaseRestored(); await h.tick(); await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.text, m.meta?.outcome]), [["run_6", "", "cancelled"], ["run_8", "", "cancelled"]]);
});

// Review P1: the migrated snapshot is persisted before the ledger stop is applied. A crash in
// between must leave the stop durably retryable on the next start.
test("a migrated stop survives a crash before its ledger turn stop", async t => {
  const legacy = [{ key: "api:caller", tasks: [{ id: "api:run_4", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiStop: { id: "stop-4", text: "stop", taskId: "api:run_4", executionTurnId: "turn-4" } } as never] }];
  const failing = { stopTurn: async () => { throw Error("crash"); }, cancelTask: async () => {} };
  const first = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: failing as never }); first.onStateChange = async () => {}; t.after(() => first.stop(0));
  first.restoreSessions(legacy);
  const snapshot = first.snapshotSessions(); // what startup persists before reconcileStoppedTasks
  await assert.rejects(first.reconcileStoppedTasks(), /crash/);
  const persisted = snapshot.find(p => p.key === "api:caller")!.tasks! as unknown as Array<Record<string, unknown>>;
  assert.equal(persisted[0]!.pendingStopTurn, "turn-4", "the stop intent is part of the persisted migration");
  assert.equal(persisted[0]!.state, "stopped");
  const stoppedTurns: string[] = [];
  const second = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: { stopTurn: async (turn: string) => { stoppedTurns.push(turn); }, cancelTask: async () => {} } as never });
  second.onStateChange = async () => {}; t.after(() => second.stop(0));
  second.restoreSessions(snapshot);
  await second.reconcileStoppedTasks();
  assert.deepEqual(stoppedTurns, ["turn-4"]);
  assert.equal(second.sessions.get("api:caller")!.tasks![0]!.pendingStopTurn, undefined);
});

// Review P1: an answer held only on the task (absent from the saved outbox) is held until startup
// is ready like any restored reply, and the startup release condition sees it.
test("a held-only migrated answer is held until startup release, then delivered", async t => {
  const h = new Harness({ runtime: new FakeRuntime(() => "unused") }); const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const entry = { id: "only-task", sessionKey: "api:caller", to: { channel: "api", target: "run_3" }, text: "nur am Task" };
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "t3", original: "x", state: "waiting", depth: 0, apiHold: { deadline: 1, entry } } as never] }]);
  await h.tick(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.sent, [], "not delivered before startup releases restored replies");
  assert.equal(h.outboxEntries().length, 1, "visible to the startup release condition");
  h.releaseRestored(); await h.tick(); await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.text]), [["run_3", "nur am Task"]]);
});

// Review P1: a persisted stop with a pending API input and no held answer must end the run
// (cancelled), and run reconciliation must use the restored live inbox, not the saved one.
test("a pending API input under a persisted stop ends its run cancelled", async t => {
  const h = new Harness({ runtime: new FakeRuntime(() => "darf nicht laufen"), executionStore: { stopTurn: async () => {}, cancelTask: async () => {} } as never });
  const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_2", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiStop: { id: "stop-2", text: "stop", taskId: "api:run_2" } } as never] }]);
  const saved = [{ id: "api:run_2b", source: "api", sessionKey: "api:caller", text: "weiter", taskId: "api:run_2", replyTo: { channel: "api", target: "run_2b" } } as never];
  h.restorePending(saved);
  const alive = apiRunAlive(h.pendingInputs(), h.outboxEntries());
  assert.equal(alive({ run_id: "run_2b", input_id: "api:run_2b" } as never), true, "kept alive only by its terminal cancelled answer");
  assert.equal(h.pendingInputs().length, 0);
  await h.reconcileStoppedTasks(); h.releaseRestored(); await h.tick(); await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.text, m.meta?.outcome]), [["run_2b", "", "cancelled"]]);
});

test("a persisted stop without held answer or pending input ends its run cancelled", async t => {
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: { stopTurn: async () => {}, cancelTask: async () => {} } as never });
  const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_1", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiStop: { id: "api:run_1", text: "x", taskId: "api:run_1", replyTo: { channel: "api", target: "run_1" } } } as never] }]);
  assert.equal(apiRunAlive(h.pendingInputs(), h.outboxEntries())({ run_id: "run_1", input_id: "api:run_1" } as never), true);
  await h.reconcileStoppedTasks(); h.releaseRestored(); await h.tick(); await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.text, m.meta?.outcome]), [["run_1", "", "cancelled"]]);
});

test("the stop fence of a migrated stop survives a restart before startup reconciliation", async t => {
  const first = new Harness({ runtime: new FakeRuntime(() => "unused") }); first.onStateChange = async () => {}; t.after(() => first.stop(0));
  first.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_0", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiStop: { id: "stop-0", text: "stop", taskId: "api:run_0" } } as never] }]);
  const snapshot = first.snapshotSessions(); // persisted migration; crash before reconcileStoppedTasks
  const second = new Harness({ runtime: new FakeRuntime(() => "darf nicht laufen"), executionStore: { stopTurn: async () => {}, cancelTask: async () => {} } as never });
  second.onStateChange = async () => {}; t.after(() => second.stop(0));
  second.restoreSessions(snapshot);
  second.restorePending([{ id: "cont-0", source: "cron", sessionKey: "api:caller", text: "weiter", taskId: "api:run_0", continuationDepth: 1 } as never]);
  assert.deepEqual(second.pendingInputs().map(input => input.id), []);
  await second.reconcileStoppedTasks();
  assert.equal(second.sessions.get("api:caller")!.tasks![0]!.stopFence, undefined);
});

test("a saved answer for the same run wins over a cancellation synthesized by the migration", async t => {
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: { stopTurn: async () => {}, cancelTask: async () => {} } as never });
  const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_x", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiStop: { id: "api:run_x", text: "x", taskId: "api:run_x", replyTo: { channel: "api", target: "run_x" } } } as never] }]);
  h.restoreOutbox([{ id: "saved-answer", sessionKey: "api:caller", to: { channel: "api", target: "run_x" }, text: "", outcome: "cancelled" } as never]);
  await h.reconcileStoppedTasks(); h.releaseRestored(); await h.tick(); await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.meta?.deliveryId]), [["run_x", "saved-answer"]]);
});

// Review P1: crash after the turn's newer answer was settled in the ledger but before the task's
// checkpointed hold was updated: the settled answer ends the run, never the stale held one.
test("a settled newer answer replaces a stale migrated held answer of the same run", async t => {
  const newer = { id: "settled-new", sessionKey: "api:caller", to: { channel: "api", target: "run_s" }, text: "neu" };
  const store = { stopTurn: async () => {}, cancelTask: async () => {},
    turn: (id: string) => id === "turn-s" ? { id, sessionKey: "api:caller", state: "settled", settlement: { outbox: [newer], consumed: [] } } : undefined };
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: store as never });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const stale = { id: "held-old", sessionKey: "api:caller", to: { channel: "api", target: "run_s" }, text: "alt" };
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_s", original: "x", state: "waiting", depth: 0, apiHold: { deadline: 1, entry: stale } } as never] }]);
  h.restorePending([{ id: "api:run_s", source: "api", sessionKey: "api:caller", text: "x", taskId: "api:run_s", executionTurnId: "turn-s", started: true, replyTo: { channel: "api", target: "run_s" } } as never]);
  assert.deepEqual(h.outboxEntries().map(entry => entry.id), [], "the stale held answer never reaches the run");
});

// A persisted stop decides the run's terminal state: like the retired release (stopped → cancelled)
// and the ledger's stopped settlement, a settled answer of a stopped task ends its run cancelled.
test("under a persisted stop, a settled answer of the dropped input ends its run cancelled exactly once", async t => {
  const settledAnswer = { id: "settled-z", sessionKey: "api:caller", to: { channel: "api", target: "run_z" }, text: "Erfolg" };
  const store = { stopTurn: async () => {}, cancelTask: async () => {},
    turn: (id: string) => id === "turn-z" ? { id, sessionKey: "api:caller", state: "settled", settlement: { outbox: [settledAnswer], consumed: [] } } : undefined };
  const h = new Harness({ runtime: new FakeRuntime(() => "darf nicht laufen"), executionStore: store as never });
  const api = new ApiFake(); h.addChannel(api); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const stale = { id: "held-z", sessionKey: "api:caller", to: { channel: "api", target: "run_z" }, text: "alt" };
  h.restoreSessions([{ key: "api:caller", tasks: [{ id: "api:run_z", original: "x", state: "active", depth: 0, apiRevoking: true,
    apiHold: { deadline: 1, entry: stale }, apiStop: { id: "stop-z", text: "stop", taskId: "api:run_z" } } as never] }]);
  h.restorePending([{ id: "api:run_z", source: "api", sessionKey: "api:caller", text: "x", taskId: "api:run_z", executionTurnId: "turn-z", started: true, replyTo: { channel: "api", target: "run_z" } } as never]);
  await h.reconcileStoppedTasks(); h.releaseRestored(); await h.tick(); await h.drained();
  assert.deepEqual(api.sent.map(m => [m.to.target, m.text, m.meta?.outcome]), [["run_z", "", "cancelled"]]);
});
