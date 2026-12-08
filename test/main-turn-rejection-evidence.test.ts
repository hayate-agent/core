import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { COMMANDS, type CommandContext } from "../src/commands.js";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { StateStore } from "../src/state.js";
import { FakeRuntime } from "./fakes.js";

test("rejected run evidence persists without clearing the stop or settling the owner", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-rejection-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.stopTurn("turn", "main");
  await store.recordTurnRunRejection("turn", "main", 123);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main"), {
    id: "turn", sessionKey: "main", state: "running", preEffect: true, stopped: true, runRejectedAt: 123,
  });
  await assert.rejects(reopened.recordTurnRunRejection("turn", "other", 124), /Unknown running turn/);
  await assert.rejects(reopened.recordTurnRunRejection("turn", "main", NaN), /Invalid turn rejection marker/);
  await reopened.settleTurn("turn", "main", { outbox: [], consumed: [] });
  await assert.rejects(reopened.recordTurnRunRejection("turn", "main", 125), /Unknown running turn/);
});

test("a retained rejected turn is not replayed by a later pump, including after reload and stop", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-rejection-hold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnRunRejection("turn", "main", 123);
  const reopened = new ExecutionStore(file); await reopened.load();
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue" });
  const state = harness.state("main");
  const input = { source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn", started: true };
  state.queue.push(input);
  const internals = harness as unknown as { pump: (s: object) => Promise<void> };
  await internals.pump(state);
  assert.equal(runtime.opened.length, 0);
  await reopened.stopTurn("turn", "main");
  await internals.pump(state);
  assert.deepEqual(state.queue, [input]);
  assert.equal(runtime.opened.length, 0);
  assert.equal(reopened.turn("turn", "main")?.stopped, true);
  assert.equal(reopened.turn("turn", "main")?.state, "running");
});

test("pump unwinds a rejected owner before settling it without replay", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-pump-exit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  const state = harness.state("main");
  const input = { source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn" };
  state.queue.push(input);
  let acknowledgements = 0;
  const acknowledge = store.acknowledgeTurn.bind(store);
  store.acknowledgeTurn = async (id, session) => { await acknowledge(id, session); acknowledgements++; };
  let runs = 0;
  const internals = harness as unknown as { pump: (s: object) => Promise<void>; runTurn: () => Promise<void> };
  internals.runTurn = async () => { runs++; await store.recordTurnToolDispatch("turn", "main", "call", "effect", {}); throw Error("failed owner"); };
  await internals.pump(state);
  assert.equal(runs, 1);
  assert.equal(state.queue.length, 1);
  assert.equal(store.turn("turn", "main")?.state, "running");
  await internals.pump(state);
  assert.equal(runs, 1, "the failed owner must not be executed again");
  assert.equal(acknowledgements, 1, "settlement must be acknowledged");
  assert.equal(state.queue.length, 0);
  assert.equal(store.turn("turn", "main")?.state, "settled");
  assert.equal(store.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "unknown", "the uncertain effect must remain recorded");
  await harness.stop(1000, 1000);
});

test("same-process settlement failure retains an exited owner without replay", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-pump-settlement-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  const state = harness.state("main");
  state.queue.push({ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn" });
  let runs = 0;
  const internals = harness as unknown as { pump: (s: object) => Promise<void>; runTurn: () => Promise<void> };
  internals.runTurn = async () => { runs++; throw Error("failed owner"); };
  await internals.pump(state);
  const settle = store.resolveInterruptedTurn.bind(store);
  store.resolveInterruptedTurn = async () => { throw Error("disk failure"); };
  await internals.pump(state);
  assert.equal(runs, 1);
  assert.equal(state.queue.length, 1);
  assert.equal(store.turn("turn", "main")?.state, "running");
  store.resolveInterruptedTurn = settle;
  await internals.pump(state);
  assert.equal(runs, 1);
  assert.equal(state.queue.length, 0);
  assert.equal(store.turn("turn", "main"), undefined);
  await harness.stop(1000, 1000);
});

test("an exited rejected owner settles without replay in the same process", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-exited-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "external-effect", {});
  await store.recordTurnRunRejection("turn", "main", 123);
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  const state = harness.state("main");
  const input = { source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn", started: true };
  state.queue.push(input);
  const internals = harness as unknown as { pump: (s: object) => Promise<void>; exitedRejectedTurnInputs: WeakSet<object> };
  let acknowledgements = 0;
  const acknowledge = store.acknowledgeTurn.bind(store);
  store.acknowledgeTurn = async (id, session) => { await acknowledge(id, session); acknowledgements++; };
  await internals.pump(state);
  assert.equal(state.queue.length, 1, "rejection alone does not establish owner exit");
  internals.exitedRejectedTurnInputs.add(input);
  await internals.pump(state);
  assert.equal(runtime.opened.length, 0, "uncertain effects are not replayed");
  assert.equal(acknowledgements, 1, "settlement must be acknowledged");
  assert.equal(state.queue.length, 0);
  assert.equal(store.turn("turn", "main")?.state, "settled");
  assert.equal(store.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "unknown", "the uncertain effect must remain recorded");
  await harness.stop(1000, 1000);
});

test("a restored interrupted turn without a rejection marker is not blindly replayed", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-crash-hold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "external-effect", {});
  const ref = await store.enrollTask("main", "operator", "Original request", "operator", "operator");
  const reopened = new ExecutionStore(file); await reopened.load();
  let acknowledgements = 0;
  const acknowledge = reopened.acknowledgeTurn.bind(reopened);
  reopened.acknowledgeTurn = async (id, session) => { await acknowledge(id, session); acknowledgements++; };
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue" });
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", taskRef: ref, taskRevision: 1, started: true, replays: 10,
    topicPending: { attempts: 0, nextAt: Date.now() + 60_000 } }]);
  const state = harness.state("main");
  harness.releaseRestored();
  for (let i = 0; i < 100 && acknowledgements === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(acknowledgements, 1, "settlement must be acknowledged after inbox save");
  assert.equal(runtime.opened.length, 0, "an interrupted tool effect must not be blindly repeated");
  assert.equal(state.queue.length, 0, "the interrupted turn must not permanently block later input");
  assert.equal(reopened.turn("turn", "main")?.state, "settled");
  const afterSettlement = new ExecutionStore(file); await afterSettlement.load();
  assert.equal(afterSettlement.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "unknown", "acknowledgement must retain the uncertain effect durably");
  assert.equal(reopened.coreTask(ref.id)!.technical.state, "failed");
  assert.match(reopened.coreTask(ref.id)!.technical.evidence!, /effects could not be fully verified/);
  await harness.stop(1000, 1000);
});

test("a failed interrupted-turn settlement retains the input without replay", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-settlement-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "external-effect", {});
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", started: true }]);
  const state = harness.state("main");
  const settle = store.resolveInterruptedTurn.bind(store);
  store.resolveInterruptedTurn = async () => { throw Error("disk failure"); };
  harness.releaseRestored();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(runtime.opened.length, 0);
  assert.equal(state.queue.length, 1);
  assert.equal(store.turn("turn", "main")?.state, "running");
  store.resolveInterruptedTurn = settle;
  await (harness as unknown as { pump: (s: object) => Promise<void> }).pump(state);
  assert.equal(runtime.opened.length, 0);
  assert.equal(state.queue.length, 0);
  await harness.stop(1000, 1000);
});

test("a started restored turn missing its ledger entry (crash before beginTurn) settles once, never replays or stalls", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-missing-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const seed = new ExecutionStore(file); await seed.load();
  const ref = await seed.enrollTask("main", "operator", "Original request", "operator", "operator");
  const store = new ExecutionStore(file); await store.load();
  const runtime = new FakeRuntime();
  const labels: string[] = [];
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async text => { labels.push(text); return ["topic"]; } });
  // Model the durable host owner required for a later topic-labeler call.
  harness.onStateChange = async () => {};
  // Crash after the started save, before beginTurn; the topic was still pending (due now).
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "missing", taskRef: ref, taskRevision: 1, started: true,
    topicPending: { attempts: 0, nextAt: 0 } }]);
  const state = harness.state("main");
  harness.releaseRestored();
  for (let i = 0; i < 100 && state.queue.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(runtime.opened.length, 0, "no blind replay of a turn whose pre-beginTurn window is unproven");
  assert.deepEqual(labels, [], "topic labeling is not re-run for a settled interrupted input");
  assert.equal(state.queue.length, 0, "the session queue is not stalled permanently");
  assert.equal(store.coreTask(ref.id)!.technical.state, "failed");
  assert.match(store.coreTask(ref.id)!.technical.evidence!, /effects could not be fully verified/);
  // A later operator input on the same session runs normally.
  await harness.submit({ source: "channel", sessionKey: "main", text: "next" });
  for (let i = 0; i < 100 && runtime.opened.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(runtime.opened.length, 1, "later input is not blocked");
  await harness.stop(1000, 1000);
});

test("a failed settlement of an unrecorded started turn keeps it held and retries without replay", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-missing-ledger-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "missing", started: true }]);
  const state = harness.state("main");
  const settle = store.settleUnrecordedTurn.bind(store);
  store.settleUnrecordedTurn = async () => { throw Error("disk failure"); };
  harness.releaseRestored();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(runtime.opened.length, 0);
  assert.equal(state.queue.length, 1);
  assert.equal(store.turn("missing", "main"), undefined);
  store.settleUnrecordedTurn = settle;
  await (harness as unknown as { pump: (s: object) => Promise<void> }).pump(state);
  for (let i = 0; i < 100 && state.queue.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(runtime.opened.length, 0);
  assert.equal(state.queue.length, 0);
  await harness.stop(1000, 1000);
});

test("settleUnrecordedTurn records a settled turn without pre-effect phase and refuses an existing record", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-unrecorded-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.settleUnrecordedTurn("lost", "main", { outbox: [], consumed: [] });
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.equal(reopened.turn("lost", "main")?.state, "settled");
  assert.equal(reopened.turn("lost", "main")?.preEffect, undefined);
  await assert.rejects(reopened.settleUnrecordedTurn("lost", "main", { outbox: [], consumed: [] }), /already recorded/);
  await reopened.beginTurn("live", "main");
  await assert.rejects(reopened.settleUnrecordedTurn("live", "other", { outbox: [], consumed: [] }), /already recorded/);
  assert.equal(reopened.turn("live", "main")?.state, "running");
});

test("a pre-effect retry does not invoke the labeler again once the topic assignment was persisted", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-topic-pre-effect-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const seed = new ExecutionStore(file); await seed.load();
  await seed.beginTurn("turn", "main");
  const store = new ExecutionStore(file); await store.load();
  const runtime = new FakeRuntime();
  const labels: string[] = [];
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async text => { labels.push(text); return ["topic"]; } });
  // Labeling already completed and persisted (outputTags) before the crash: no topicPending.
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", started: true, outputTags: ["topic"] }]);
  harness.releaseRestored();
  for (let i = 0; i < 100 && runtime.opened.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(runtime.opened.length, 1, "pre-effect turn is retried once");
  assert.deepEqual(labels, [], "no labeler call for an input whose assignment was persisted");
  await harness.stop(1000, 1000);
});

test("topic in-flight marker precedes the call and prevents replay after restart", async () => {
  let saved: ReturnType<Harness["pendingInputs"]> = [];
  let calls = 0, fallbackSaved = false;
  const first = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; assert.equal(saved[0]?.topicPending?.inFlight, true); throw Error("unknown outcome"); } });
  first.onStateChange = async () => {
    saved = structuredClone(first.pendingInputs());
    if (saved[0] && !saved[0].topicPending && Array.isArray(saved[0].outputTags) && saved[0].outputTags.length === 0) fallbackSaved = true;
  };
  const input = { source: "channel" as const, sessionKey: "main", text: "label me", topicPending: { attempts: 0, nextAt: 0 } };
  first.state("main").queue.push(input);
  await (first as any).pump(first.state("main"));
  assert.equal(calls, 1);
  assert.equal(fallbackSaved, true, "the exited labeler owner resolves without replay in the same process");
  // Model a crash at the durable intent boundary, before fallback was persisted.
  saved = [{ source: "channel", sessionKey: "main", text: "label me", topicPending: { attempts: 0, nextAt: 0, inFlight: true } }];
  const runtime = new FakeRuntime();
  const restarted = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["topic"]; } });
  restarted.onStateChange = async () => {};
  restarted.restorePending(structuredClone(saved));
  restarted.releaseRestored();
  await (restarted as any).pump(restarted.state("main"));
  assert.equal(restarted.observeSession("main")?.topicLabelingUnknown, 1);
  assert.equal(await restarted.retryTopicLabels(), 0);
  assert.equal(calls, 1);
  assert.equal(runtime.opened.length, 0);
});

test("a live topic labeler is not replaced by fallback until its owner exits", async () => {
  const runtime = new FakeRuntime();
  let rejectLabel!: (reason: Error) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0, fallbackSaved = false;
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; entered(); return new Promise<string[]>((_resolve, reject) => { rejectLabel = reject; }); } });
  harness.onStateChange = async () => {
    const pending = harness.pendingInputs()[0];
    if (pending && !pending.topicPending && Array.isArray(pending.outputTags) && !pending.outputTags.length) fallbackSaved = true;
  };
  harness.state("main").queue.push({ source: "channel", sessionKey: "main", text: "live label", topicPending: { attempts: 0, nextAt: 0 } });
  const owner = (harness as any).pump(harness.state("main"));
  await started;
  await (harness as any).pump(harness.state("main"));
  assert.equal(calls, 1);
  assert.equal(fallbackSaved, false);
  assert.equal(runtime.opened.length, 0);
  rejectLabel(Error("outcome unknown"));
  await owner;
  assert.equal(calls, 1);
  assert.equal(fallbackSaved, true);
  assert.equal(runtime.opened.length, 1);
  await harness.stop(1000, 1000);
});

test("restored unknown topic is durably resolved without another labeler call before inference", async () => {
  const runtime = new FakeRuntime();
  let calls = 0;
  let saved: ReturnType<Harness["pendingInputs"]> = [];
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["unsafe"]; } });
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "resume me",
    topicPending: { attempts: 0, nextAt: 0, inFlight: true } }]);
  const input = harness.state("main").queue[0]!;
  (harness as any).inbox.restored.delete(input);
  harness.onStateChange = async () => {
    saved = structuredClone(harness.pendingInputs());
    if (!input.started) {
      assert.equal(runtime.opened.length, 0, "fallback persisted before inference");
      assert.equal(saved[0]?.topicPending, undefined);
      assert.deepEqual(saved[0]?.outputTags, []);
      assert.ok(saved[0]?.completionAnchor);
    }
  };
  await (harness as any).pump(harness.state("main"));
  assert.equal(calls, 0);
  assert.equal(runtime.opened.length, 1);
  await harness.stop(1000, 1000);
});

test("failed restored topic fallback save holds inference and never retries labeling", async () => {
  const runtime = new FakeRuntime();
  let calls = 0, saves = 0;
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["unsafe"]; } });
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "resume me",
    topicPending: { attempts: 0, nextAt: 0, inFlight: true } }]);
  const input = harness.state("main").queue[0]!;
  (harness as any).inbox.restored.delete(input);
  harness.onStateChange = async () => { saves++; throw Error("uncertain fallback save"); };
  await (harness as any).pump(harness.state("main"));
  await (harness as any).pump(harness.state("main"));
  assert.equal(saves, 1);
  assert.equal(calls, 0);
  assert.equal(runtime.opened.length, 0);
  assert.ok((harness as any).inbox.unsaved.has(input));
  harness.onStateChange = async () => { saves++; };
  await (harness as any).persistQueued();
  // persistQueued releases the fence only after the save succeeds and starts
  // the regular pump asynchronously. Never re-invoke the labeler.
  for (let i = 0; i < 50 && !runtime.opened.length; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(runtime.opened.length, 1);
  assert.equal(calls, 0);
  assert.ok(saves >= 2);
  await harness.stop(1000, 1000);
});

test("retrying topic labels cannot race an active labeler", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; entered(); await gate; return ["topic"]; } });
  harness.onStateChange = async () => {};
  harness.state("main").queue.push({ source: "channel", sessionKey: "main", text: "label me", topicPending: { attempts: 0, nextAt: 0 } });
  const pumping = (harness as any).pump(harness.state("main"));
  await started;
  try {
    assert.equal(await harness.retryTopicLabels(), 0);
    assert.equal(calls, 1);
    assert.equal(harness.observeSession("main")?.topicLabelingUnknown, 1);
  } finally {
    release();
    await pumping;
    await harness.stop(1000, 1000);
  }
  assert.equal(calls, 1);
});

test("topic in-flight inbox survives StateStore serialization after a failed result save", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "topic-inflight-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const store = new StateStore(file);
  let calls = 0, saves = 0;
  const first = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["topic"]; } });
  first.state("main").queue.push({ source: "channel", sessionKey: "main", text: "label me", topicPending: { attempts: 0, nextAt: 0 } });
  first.onStateChange = async () => {
    if (++saves === 2) throw Error("result save failed before publication");
    await store.capture(() => ({ version: 1, paused: false, busyMode: "queue", sessions: [], pending: first.pendingInputs() }));
  };
  await (first as any).pump(first.state("main"));
  assert.equal(calls, 1);
  assert.equal(saves, 2);
  const saved = await new StateStore(file).load();
  assert.equal(saved?.pending?.[0]?.topicPending?.inFlight, true);
  const runtime = new FakeRuntime();
  const restarted = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["topic"]; } });
  restarted.onStateChange = async () => {};
  restarted.restorePending(saved!.pending!);
  restarted.releaseRestored();
  await (restarted as any).pump(restarted.state("main"));
  assert.equal(await restarted.retryTopicLabels(), 0);
  assert.equal(calls, 1);
  // Restored uncertain labeling is not replayed; fallback may already have
  // started normal processing asynchronously after releaseRestored().
  assert.ok(runtime.opened.length <= 1);
  assert.equal(calls, 1);
});

test("topic preparation failure backs off before any intent or labeler call", async () => {
  let calls = 0, saves = 0;
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["topic"]; } });
  harness.onStateChange = async () => { saves++; };
  const state = harness.state("main");
  (state as any).completionRecent = [() => {}]; // structuredClone fails before the callback
  const input = { source: "channel" as const, sessionKey: "main", text: "label me", topicPending: { attempts: 0, nextAt: 0 } };
  state.queue.push(input);
  await (harness as any).pump(state);
  assert.equal(calls, 0);
  assert.equal(saves, 1);
  assert.equal(input.topicPending.attempts, 1);
  assert.ok(input.topicPending.nextAt > Date.now());
  await (harness as any).pump(state);
  assert.equal(calls, 0);
  assert.equal(saves, 1);
});

test("topic intent save failure retries only the intent and never calls the labeler", async () => {
  let saves = 0, calls = 0;
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["topic"]; } });
  const input = { source: "channel" as const, sessionKey: "main", text: "label me", topicPending: { attempts: 0, nextAt: 0, inFlight: false } };
  harness.onStateChange = async () => { saves++; assert.equal(input.topicPending.inFlight, true); throw Error("uncertain save"); };
  harness.state("main").queue.push(input);
  await (harness as any).pump(harness.state("main"));
  await (harness as any).pump(harness.state("main"));
  assert.equal(saves, 2);
  assert.equal(calls, 0);
  assert.equal(input.topicPending.inFlight, false);
});

test("topic result save failure retains assignment without repeating labeler", async () => {
  let saves = 0, calls = 0;
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["topic"]; } });
  harness.onStateChange = async () => { if (++saves === 2) throw Error("uncertain result save"); };
  const input = { source: "channel" as const, sessionKey: "main", text: "label me", topicPending: { attempts: 0, nextAt: 0 } };
  harness.state("main").queue.push(input);
  await (harness as any).pump(harness.state("main"));
  assert.equal(saves, 2);
  assert.equal(calls, 1);
  assert.deepEqual(input.topicPending, undefined);
  await (harness as any).pump(harness.state("main"));
  assert.equal(calls, 1);
  assert.equal(saves, 2);
});

test("pre-effect marker: set only on a new record, cleared write-ahead, contradicted by any tool evidence", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-pre-effect-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  let store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  assert.equal(store.turn("turn", "main")?.preEffect, true);
  assert.equal(await store.markTurnEffectsBegun("turn", "main"), true);
  assert.equal(await store.markTurnEffectsBegun("turn", "main"), true); // idempotent
  store = new ExecutionStore(file); await store.load();
  assert.equal(store.turn("turn", "main")?.preEffect, undefined);
  // A durable stop between admission and the transition is reported, never admitted;
  // the marker is still cleared so a later restart cannot retry the stopped turn.
  await store.beginTurn("stopped-before-mark", "main");
  await store.stopTurn("stopped-before-mark", "main");
  assert.equal(await store.markTurnEffectsBegun("stopped-before-mark", "main"), false);
  assert.equal(store.turn("stopped-before-mark", "main")?.preEffect, undefined);
  assert.equal(await store.resolveInterruptedTurn("stopped-before-mark", "main", 3, { outbox: [], consumed: [] }), "settled");
  // Re-beginning an existing record (restart/yield/legacy) never re-asserts the phase.
  await store.beginTurn("turn", "main");
  assert.equal(store.turn("turn", "main")?.preEffect, undefined);
  // Duplicate identity across conversations is refused; marking is identity-bound.
  await assert.rejects(store.beginTurn("turn", "other"), /Turn identity conflict/);
  await assert.rejects(store.markTurnEffectsBegun("turn", "other"), /Unknown running turn/);
  await assert.rejects(store.markTurnEffectsBegun("missing", "main"), /Unknown running turn/);
  for (const [id, observe] of [["dispatch", () => store.recordTurnToolDispatch("dispatch", "main", "call", "effect", {})],
    ["event", () => store.recordTurnToolEvent("event", "main", { phase: "start", callId: "c", name: "effect" })],
    ["anonymous", () => store.recordTurnToolEvent("anonymous", "main")]] as const) {
    await store.beginTurn(id, "main");
    await observe();
    assert.equal(store.turn(id, "main")?.preEffect, undefined, `${id} contradicts the pre-effect phase`);
  }
  await store.settleTurn("turn", "main", { outbox: [], consumed: [] });
  await assert.rejects(store.markTurnEffectsBegun("turn", "main"), /Unknown running turn/);
});

test("pre-effect retry admission is durable, bounded and refused for stop, rejection, effects and legacy records", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-pre-effect-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  let store = new ExecutionStore(file); await store.load();
  const settlement = { outbox: [], consumed: [] };
  await store.beginTurn("safe", "main");
  assert.equal(await store.resolveInterruptedTurn("safe", "main", 2, settlement), "retry");
  store = new ExecutionStore(file); await store.load();
  assert.equal(store.turn("safe", "main")?.preEffectRetries, 1, "the admission counter survives a restart");
  assert.equal(store.turn("safe", "main")?.preEffect, true, "the retry is still before any effect");
  assert.equal(await store.resolveInterruptedTurn("safe", "main", 2, settlement), "retry");
  assert.equal(await store.resolveInterruptedTurn("safe", "main", 2, settlement), "settled", "crash loops are bounded");
  assert.equal(store.turn("safe", "main")?.state, "settled");
  await store.beginTurn("disabled", "main");
  assert.equal(await store.resolveInterruptedTurn("disabled", "main", 0, settlement), "settled", "a zero bound disables retry");
  for (const id of ["legacy", "dispatched", "observed", "stopped", "rejected"]) {
    await store.beginTurn(id, "main");
    // A record from before the marker existed has the same shape as a cleared one.
    if (id === "legacy") await store.markTurnEffectsBegun(id, "main");
    if (id === "dispatched") await store.recordTurnToolDispatch(id, "main", "call", "effect", {});
    if (id === "observed") await store.recordTurnToolEvent(id, "main");
    if (id === "stopped") await store.stopTurn(id, "main");
    if (id === "rejected") await store.recordTurnRunRejection(id, "main", 123);
    assert.equal(await store.resolveInterruptedTurn(id, "main", 3, settlement), "settled", id);
  }
  store = new ExecutionStore(file); await store.load();
  for (const id of ["legacy", "dispatched", "observed", "stopped", "rejected"]) assert.equal(store.turn(id, "main")?.state, "settled");
  assert.equal(store.turn("stopped", "main")?.stopped, true);
});

test("failed pre-effect ledger writes roll back without asserting a false phase", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-pre-effect-rollback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  const storage = (store as unknown as { storage: { save: (...args: unknown[]) => Promise<void> } }).storage;
  const save = storage.save;
  storage.save = async () => { throw Error("simulated ledger write failure"); };
  await assert.rejects(store.markTurnEffectsBegun("turn", "main"), /simulated ledger write failure/);
  assert.equal(store.turn("turn", "main")?.preEffect, true, "the caller must not proceed: nothing has run");
  await assert.rejects(store.resolveInterruptedTurn("turn", "main", 1, { outbox: [], consumed: [] }), /simulated ledger write failure/);
  assert.equal(store.turn("turn", "main")?.preEffectRetries, undefined, "an uncommitted admission is not counted or granted");
  storage.save = save;
  const reload = new ExecutionStore(file); await reload.load();
  assert.deepEqual(reload.turn("turn", "main"), { id: "turn", sessionKey: "main", state: "running", preEffect: true });
});

test("restart before the effect boundary resumes the original turn exactly once without an interruption notice", { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-pre-effect-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  const ref = await store.enrollTask("main", "operator", "Original request", "operator", "operator");
  const reopened = new ExecutionStore(file); await reopened.load();
  const runtime = new FakeRuntime();
  let beforeTurn = 0, labeled = 0;
  const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue",
    beforeTurn: async () => { beforeTurn++; }, topicLabeler: async () => { labeled++; return []; } });
  try {
    harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", taskRef: ref, taskRevision: 1, started: true, replays: 10 }]);
    const state = harness.state("main");
    harness.releaseRestored();
    // releaseRestored starts the pump synchronously, but its ledger I/O is asynchronous.
    await harness.waitForSessionIdle("main");
    assert.equal(runtime.opened.length, 1, "proven effect-free turn is resumed");
    assert.deepEqual(runtime.sessions.get("main")?.prompts.filter(text => text.includes("original")).length, 1);
    assert.equal(beforeTurn, 1, "each hook runs exactly once");
    assert.equal(labeled, 0, "topic preparation is not repeated");
    assert.equal(state.queue.length, 0, "the restored input is not retained for another attempt");
    assert.notEqual(reopened.turn("turn", "main")?.state, "running", "the recovered turn is no longer running in the ledger");
    assert.ok(!state.outbox.some(entry => /Turn interrupted/.test(entry.text)));
    assert.ok(!JSON.stringify(reopened.snapshot().turns ?? []).includes("Turn interrupted"));
  } finally {
    await harness.stop(1000, 1000);
  }
});

test("restart after the effect boundary, of a legacy record or of a stopped turn settles conservatively without any hook", async t => {
  for (const variant of ["after-marker", "legacy", "stopped"] as const) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `turn-pre-effect-${variant}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "ledger.json");
    const store = new ExecutionStore(file); await store.load();
    await store.beginTurn("turn", "main");
    if (variant !== "stopped") await store.markTurnEffectsBegun("turn", "main");
    else await store.stopTurn("turn", "main");
    const reopened = new ExecutionStore(file); await reopened.load();
    const runtime = new FakeRuntime();
    let hooks = 0;
    const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue",
      beforeTurn: async () => { hooks++; }, beforeExecution: () => { hooks++; }, topicLabeler: async () => { hooks++; return []; } });
    harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", started: true }]);
    const state = harness.state("main");
    harness.releaseRestored();
    for (let i = 0; i < 100 && reopened.turn("turn", "main"); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(runtime.opened.length, 0, `${variant}: not resumed`);
    assert.equal(hooks, 0, `${variant}: no hook is invoked`);
    assert.equal(state.queue.length, 0, `${variant}: later input is not blocked`);
    assert.equal(reopened.turn("turn", "main"), undefined, `${variant}: settlement is acknowledged`);
    await harness.stop(1000, 1000);
  }
});

test("progressEvidence runs only after the durable effect boundary, never in a replayable window or on conservative settlement", async t => {
  // 1. Failed write-ahead transition: the callback must not have run.
  {
    const dir = await mkdtemp(path.join(os.tmpdir(), "turn-evidence-write-failure-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
    let calls = 0;
    const harness = new Harness({ runtime: new FakeRuntime(), executionStore: store, tickMs: 60_000, busyMode: "queue",
      progressEvidence: async () => { calls++; return "tree"; } });
    const state = harness.state("main");
    state.queue.push({ source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn" });
    store.markTurnEffectsBegun = async () => { throw Error("disk failure"); };
    await (harness as unknown as { pump: (s: object) => Promise<void> }).pump(state);
    assert.equal(calls, 0, "no evidence callback before the boundary is durable");
    assert.equal(store.turn("turn", "main")?.preEffect, true);
    await harness.stop(1000, 1000);
  }
  // 2. Admitted pre-effect retry: the callback observes the cleared marker each time it runs.
  {
    const dir = await mkdtemp(path.join(os.tmpdir(), "turn-evidence-resume-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "ledger.json");
    const store = new ExecutionStore(file); await store.load();
    await store.beginTurn("turn", "main");
    const reopened = new ExecutionStore(file); await reopened.load();
    const runtime = new FakeRuntime();
    const markers: unknown[] = [];
    const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue",
      progressEvidence: async () => { markers.push(reopened.turn("turn", "main")?.preEffect); return "tree"; } });
    harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", started: true }]);
    harness.releaseRestored();
    for (let i = 0; i < 100 && reopened.turn("turn", "main")?.state !== "settled" && reopened.turn("turn", "main"); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(runtime.opened.length, 1);
    assert.ok(markers.length > 0, "the resumed turn still reads evidence");
    assert.ok(markers.every(marker => marker === undefined), "never while the pre-effect marker is durable");
    await harness.stop(1000, 1000);
  }
  // 3. Conservative settlement (after-marker, stopped, missing ledger record): no callback.
  for (const variant of ["after-marker", "stopped", "unrecorded"] as const) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `turn-evidence-${variant}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "ledger.json");
    const store = new ExecutionStore(file); await store.load();
    if (variant !== "unrecorded") await store.beginTurn("turn", "main");
    if (variant === "after-marker") await store.markTurnEffectsBegun("turn", "main");
    if (variant === "stopped") await store.stopTurn("turn", "main");
    const reopened = new ExecutionStore(file); await reopened.load();
    const runtime = new FakeRuntime();
    let calls = 0;
    const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue",
      progressEvidence: async () => { calls++; return "tree"; } });
    harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", started: true }]);
    const state = harness.state("main");
    harness.releaseRestored();
    for (let i = 0; i < 100 && (state.queue.length > 0 || state.current); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(runtime.opened.length, 0, `${variant}: not resumed`);
    assert.equal(calls, 0, `${variant}: no evidence callback on settlement replay`);
    assert.equal(state.queue.length, 0, `${variant}: drained`);
    await harness.stop(1000, 1000);
  }
});

test("a failed write-ahead marker write runs no hook or prompt and retains the input", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-pre-effect-write-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  const state = harness.state("main");
  const input = { source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn" };
  state.queue.push(input);
  let runs = 0;
  const internals = harness as unknown as { pump: (s: object) => Promise<void>; runTurn: () => Promise<void> };
  internals.runTurn = async () => { runs++; };
  const mark = store.markTurnEffectsBegun.bind(store);
  store.markTurnEffectsBegun = async () => { throw Error("disk failure"); };
  await internals.pump(state);
  assert.equal(runs, 0, "no hook, channel effect or prompt before the boundary is durable");
  assert.deepEqual(state.queue, [input]);
  assert.equal(store.turn("turn", "main")?.preEffect, true);
  // Restart from that state: the retained marker is true, so recovery may resume.
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.equal(await reopened.resolveInterruptedTurn("turn", "main", 1, { outbox: [], consumed: [] }), "retry");
  store.markTurnEffectsBegun = mark;
  await internals.pump(state);
  assert.equal(runs, 1);
  await harness.stop(1000, 1000);
});

test("a stop landing between beginTurn and the write-ahead transition runs no pre-turn hook or prompt", async t => {
  for (const variant of ["ledger-stop", "conversation-stop"] as const) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `turn-stop-before-mark-${variant}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
    const runtime = new FakeRuntime();
    let beforeTurn = 0;
    const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue", beforeTurn: async () => { beforeTurn++; } });
    const state = harness.state("main");
    const begin = store.beginTurn.bind(store);
    let marked: boolean | undefined;
    const mark = store.markTurnEffectsBegun.bind(store);
    store.markTurnEffectsBegun = async (id, key) => (marked = await mark(id, key));
    store.beginTurn = async (...args: Parameters<typeof store.beginTurn>) => {
      await begin(...args);
      // Exactly the window between durable admission and the effect boundary.
      if (variant === "ledger-stop") await store.stopTurn(args[0], args[1]);
      else await harness.stopConversation("main");
    };
    state.queue.push({ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn" });
    await (harness as unknown as { pump: (s: object) => Promise<void> }).pump(state);
    assert.equal(marked, false, `${variant}: the transition reports the stop`);
    assert.equal(beforeTurn, 0, `${variant}: no pre-turn hook after a stop`);
    assert.equal([...runtime.sessions.values()].flatMap(session => session.prompts).length, 0, `${variant}: never prompted`);
    assert.equal(state.queue.length, 0, `${variant}: not retained for replay`);
    const turn = store.turn("turn", "main");
    assert.ok(!turn || (turn.stopped && turn.preEffect === undefined && turn.state === "settled"), `${variant}: settled as stopped, never retry-eligible`);
    await harness.stop(1000, 1000);
  }
});

test("a failed rejection-marker write still fences the retained input", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-marker-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  await store.beginTurn("turn", "main");
  store.recordTurnRunRejection = async () => { throw Error("disk failure"); };
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  const state = harness.state("main");
  const input = { source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn", started: true };
  const internals = harness as unknown as {
    runTurn: () => Promise<void>;
    runMonitoredMainTurn: (s: object, input: object, history: string) => Promise<void>;
    pump: (s: object) => Promise<void>;
  };
  internals.runTurn = async () => { throw Error("run rejected"); };
  await assert.rejects(internals.runMonitoredMainTurn(state, input, ""), /run rejected/);
  assert.equal(store.turn("turn", "main")?.runRejectedAt, undefined);
  state.queue.push(input);
  await internals.pump(state);
  assert.equal(runtime.opened.length, 0);
  assert.deepEqual(state.queue, [input]);
});

test("monitor records an actual rejected run without starting a replacement", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-monitor-rejection-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  await store.beginTurn("turn", "main");
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  const internals = harness as unknown as {
    runTurn: () => Promise<void>;
    runMonitoredMainTurn: (s: object, input: object, history: string) => Promise<void>;
  };
  internals.runTurn = async () => { throw Error("run rejected"); };
  await assert.rejects(internals.runMonitoredMainTurn({ key: "main" }, { executionTurnId: "turn" }, ""), /run rejected/);
  assert.equal(store.turn("turn", "main")?.state, "running");
  assert.equal(typeof store.turn("turn", "main")?.runRejectedAt, "number");
  assert.equal(runtime.opened.length, 0);
});
