import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";
import type { TurnEvent } from "../src/types.js";
import { persistToolDispatch } from "../src/runtime/pi.js";

test("exact tool results survive reload without granting turn replay", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-result-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "tool", { argument: 1 });
  const result = [{ type: "text", text: "original" }];
  await store.recordTurnToolResult("turn", "main", "call", "tool", result, false);
  result[0]!.text = "changed";
  await assert.rejects(store.recordTurnToolResult("turn", "main", "call", "tool", [], false), /Conflicting/);
  await assert.rejects(store.recordTurnToolResult("turn", "main", "unknown", "tool", [], false), /Conflicting/);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence, { coverage: "unknown", calls: [
    { id: "call", name: "tool", state: "settled", input: { argument: 1 }, result: { content: [{ type: "text", text: "original" }], isError: false } },
  ] });
});

test("parallel call evidence retains a completed result and fences an unresolved call after reload", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-parallel-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await Promise.all([
    store.recordTurnToolDispatch("turn", "main", "first", "tool", { n: 1 }),
    store.recordTurnToolDispatch("turn", "main", "second", "tool", { n: 2 }),
  ]);
  await store.recordTurnToolResult("turn", "main", "first", "tool", [{ type: "text", text: "done" }], false);
  const reopened = new ExecutionStore(file); await reopened.load();
  const evidence = reopened.turn("turn", "main")?.toolEvidence;
  assert.equal(evidence?.coverage, "unknown");
  assert.deepEqual(evidence?.calls.find(call => call.id === "first")?.result, {
    content: [{ type: "text", text: "done" }], isError: false,
  });
  assert.equal(evidence?.calls.find(call => call.id === "first")?.state, "settled");
  assert.equal(evidence?.calls.find(call => call.id === "second")?.state, "pending");
  assert.equal(evidence?.calls.find(call => call.id === "second")?.result, undefined);
});

test("failed result save keeps the dispatched call pending across reload", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-result-save-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "tool", { a: 1 });
  const storage = (store as any).storage;
  const save = storage.save.bind(storage);
  storage.save = async () => { throw Error("disk unavailable"); };
  await assert.rejects(store.recordTurnToolResult("turn", "main", "call", "tool", ["done"], false), /disk unavailable/);
  assert.equal(store.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "pending");
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.equal(reopened.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "pending");
  assert.equal(reopened.turn("turn", "main")?.toolEvidence?.calls[0]?.result, undefined);
  storage.save = save;
  await store.recordTurnToolResult("turn", "main", "call", "tool", ["done"], false);
  const completed = new ExecutionStore(file); await completed.load();
  assert.deepEqual(completed.turn("turn", "main")?.toolEvidence?.calls[0]?.result, { content: ["done"], isError: false });
});

test("observational end cannot settle a dispatched call before its result is durable", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-end-before-result-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "tool", { a: 1 });
  await store.recordTurnToolEvent("turn", "main", { phase: "end", callId: "call", name: "tool" });
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.equal(reopened.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "pending");
  await store.recordTurnToolResult("turn", "main", "call", "tool", [{ type: "text", text: "done" }], false);
  const completed = new ExecutionStore(file); await completed.load();
  assert.deepEqual(completed.turn("turn", "main")?.toolEvidence?.calls[0]?.result,
    { content: [{ type: "text", text: "done" }], isError: false });
});

test("parallel tool results stay matched and an invalid result leaves its call pending", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-results-parallel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await Promise.all(["a", "b", "c"].map(id => store.recordTurnToolDispatch("turn", "main", id, "tool", { id })));
  await assert.rejects(store.recordTurnToolResult("turn", "main", "c", "tool", { invalid: 1n }, false), /Non-serializable/);
  await Promise.all([
    store.recordTurnToolResult("turn", "main", "a", "tool", [{ type: "text", text: "A" }], false),
    store.recordTurnToolResult("turn", "main", "b", "tool", [{ type: "text", text: "B" }], true),
  ]);
  const reopened = new ExecutionStore(file); await reopened.load();
  const calls = reopened.turn("turn", "main")!.toolEvidence!.calls;
  assert.deepEqual(calls.find(c => c.id === "a")?.result, { content: [{ type: "text", text: "A" }], isError: false });
  assert.deepEqual(calls.find(c => c.id === "b")?.result, { content: [{ type: "text", text: "B" }], isError: true });
  assert.equal(calls.find(c => c.id === "c")?.state, "pending");
  assert.equal(reopened.turn("turn", "main")!.toolEvidence!.coverage, "unknown");
});

test("observed concurrent calls survive reload without claiming complete coverage or clearing stops", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolEvent("turn", "main");
  await Promise.all([
    store.recordTurnToolEvent("turn", "main", { phase: "start", callId: "a", name: "first" }),
    store.recordTurnToolEvent("turn", "main", { phase: "start", callId: "b", name: "second" }),
  ]);
  await store.recordTurnToolEvent("turn", "main", { phase: "end", callId: "a", name: "first" });
  await store.recordTurnToolEvent("turn", "main", { phase: "end", callId: "orphan", name: "third" });
  await store.recordTurnToolEvent("turn", "main", { phase: "start", name: "unidentified" });
  await store.stopTurn("turn", "main");
  await store.recordTurnRunRejection("turn", "main", 123);
  const reopened = new ExecutionStore(file); await reopened.load();
  const turn = reopened.turn("turn", "main")!;
  assert.equal(turn.stopped, true);
  assert.equal(turn.runRejectedAt, 123);
  assert.equal(turn.state, "running");
  assert.equal(typeof turn.toolEvidence?.calls[1].awaitingDispatch, "string");
  delete turn.toolEvidence?.calls[1].awaitingDispatch;
  assert.deepEqual(turn.toolEvidence, { coverage: "unknown", calls: [
    { id: "a", name: "first", state: "settled" },
    { id: "b", name: "second", state: "pending" },
    { id: "orphan", name: "third", state: "unknown" },
  ] });
  await assert.rejects(reopened.recordTurnToolEvent("turn", "other", { phase: "end", callId: "b", name: "second" }), /Unknown running turn/);
});

test("monitor drains observed tool events before a rejected turn returns", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-tools-monitor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  const harness = new Harness({ runtime: new FakeRuntime(), executionStore: store });
  const internals = harness as unknown as {
    runTurn: (s: object, input: object) => Promise<void>;
    runMonitoredMainTurn: (s: object, input: object, history: string) => Promise<void>;
    mainTurnToolEvidence: WeakMap<object, (event: Extract<TurnEvent, { type: "tool" }>) => void>;
  };
  const input = { executionTurnId: "turn" };
  internals.runTurn = async (_s, current) => {
    const observe = internals.mainTurnToolEvidence.get(current)!;
    observe({ type: "tool", phase: "start", name: "write", callId: "1" });
    observe({ type: "tool", phase: "end", name: "write", callId: "1" });
    observe({ type: "tool", phase: "start", name: "other", callId: "2" });
    throw Error("interrupted");
  };
  await assert.rejects(internals.runMonitoredMainTurn({ key: "main" }, input, ""), /interrupted/);
  const reopened = new ExecutionStore(file); await reopened.load();
  const evidence = reopened.turn("turn", "main")?.toolEvidence;
  assert.equal(typeof evidence?.calls[1].awaitingDispatch, "string");
  delete evidence?.calls[1].awaitingDispatch;
  assert.deepEqual(evidence, { coverage: "unknown", calls: [
    { id: "1", name: "write", state: "settled" }, { id: "2", name: "other", state: "pending" },
  ] });
  assert.equal(typeof reopened.turn("turn", "main")?.runRejectedAt, "number");
});

test("dispatch hook awaits durable identity and blocks on failed persistence", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-tools-barrier-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let executed = false;
  const slot = { active: true, beforeToolDispatch: async ({ callId, name, input }: { callId: string; name: string; input: unknown }) => {
    await gate;
    await store.recordTurnToolDispatch("turn", "main", callId, name, input);
  } };
  const run = persistToolDispatch(slot, { callId: "call", name: "write", input: { value: 42 } }).then(result => { if (!result) executed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executed, false);
  release(); await run;
  assert.equal(executed, true);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence, { coverage: "unknown", calls: [{ id: "call", name: "write", state: "pending", input: { value: 42 } }] });
  const denied = await persistToolDispatch({ active: true, beforeToolDispatch: async () => { throw Error("disk"); } }, { callId: "x", name: "write", input: {} });
  assert.equal(denied?.block, true);
  await assert.rejects(reopened.recordTurnToolDispatch("turn", "wrong", "x", "write", {}), /Unknown running turn/);
});

test("parallel validated dispatches persist exact inputs and reject ambiguous identities", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-dispatch-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load(); await store.beginTurn("turn", "main");
  // SDK start events precede the validated dispatch hook.
  await Promise.all(["a", "b"].map(callId => store.recordTurnToolEvent("turn", "main", { phase: "start", callId, name: "write" })));
  const inputs = [{ text: "α", nested: [true, null, { x: 7 }] }, { text: "β", n: 0 }];
  await Promise.all(inputs.map((input, i) => store.recordTurnToolDispatch("turn", "main", ["a", "b"][i], "write", input)));
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence?.calls.map(c => [c.id, c.input]), [["a", inputs[0]], ["b", inputs[1]]]);
  for (const [id, name] of [["a", "write"], ["a", "other"], ["", "write"], ["new", ""]]) {
    await assert.rejects(store.recordTurnToolDispatch("turn", "main", id, name, {}), /identity/);
  }
  const slot = { active: true, beforeToolDispatch: ({ callId, name, input }: { callId: string; name: string; input: unknown }) => store.recordTurnToolDispatch("turn", "main", callId, name, input) };
  for (const bad of [undefined, { x: undefined }, { x: NaN }, { x: 1n }, [,,], new Date(), (() => { const x: any = {}; x.self = x; return x; })()]) {
    assert.deepEqual(await persistToolDispatch(slot, { callId: "invalid", name: "write", input: bad }), { block: true, reason: "Tool dispatch evidence could not be persisted" });
  }
  for (const [callId, name] of [["a", "write"], ["", "write"], ["new", ""]]) {
    assert.deepEqual(await persistToolDispatch(slot, { callId, name, input: {} }), { block: true, reason: "Tool dispatch evidence could not be persisted" });
  }
  assert.equal(store.turn("turn", "main")?.toolEvidence?.calls.length, 2);
});

test("harness forwards validated input and blocks when the ledger save fails", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-dispatch-harness-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load(); await store.beginTurn("turn", "main");
  const harness = new Harness({ runtime: new FakeRuntime(), executionStore: store });
  const internals = harness as unknown as {
    runTurn: (s: object, input: object) => Promise<void>;
    runMonitoredMainTurn: (s: object, input: object, history: string) => Promise<void>;
    mainTurnToolEvidence: WeakMap<object, (event: Extract<TurnEvent, { type: "tool" }>) => void>;
    mainTurnToolDispatch: WeakMap<object, (call: { callId: string; name: string; input: unknown }) => Promise<void>>;
  };
  internals.runTurn = async (_s, current) => {
    internals.mainTurnToolEvidence.get(current)!({ type: "tool", phase: "start", callId: "ok", name: "write" });
    const slot = { active: true, beforeToolDispatch: internals.mainTurnToolDispatch.get(current)! };
    assert.equal(await persistToolDispatch(slot, { callId: "ok", name: "write", input: { exact: [1, "two"] } }), undefined);
    const storage = (store as any).storage;
    const save = storage.save;
    storage.save = async () => { throw Error("disk failure"); };
    try {
      assert.deepEqual(await persistToolDispatch(slot, { callId: "fail", name: "write", input: { x: 1 } }), { block: true, reason: "Tool dispatch evidence could not be persisted" });
    } finally { storage.save = save; }
  };
  await internals.runMonitoredMainTurn({ key: "main" }, { executionTurnId: "turn" }, "");
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence?.calls, [{ id: "ok", name: "write", state: "pending", input: { exact: [1, "two"] } }]);
});

test("fenced Pi calls retain both durable barriers without duplicate telemetry writes", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-fenced-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load(); await store.beginTurn("turn", "main");
  const harness = new Harness({runtime: new FakeRuntime(), executionStore: store});
  const storage = (store as any).storage;
  const saves = t.mock.method(storage, 'save');
  const host = harness as any;
  host.runTurn = async (_s: unknown, current: object) => {
    const observe = host.mainTurnToolEvidence.get(current);
    const call = {name:'read', callId:'one'};
    observe({...call, phase:'start'});
    await host.mainTurnToolDispatch.get(current)({...call,input:{path:'a'}});
    assert.equal(store.turn('turn','main')!.toolEvidence!.calls[0].state,'pending');
    await host.mainTurnToolResult.get(current)({...call,result:['answer'],isError:false});
    observe({...call,phase:'end'});
  };
  await store.markTurnEffectsBegun('turn', 'main');
  assert.deepEqual(store.turn('turn', 'main')?.toolEvidence, { coverage:'unknown', calls:[] });
  await host.runMonitoredMainTurn({key:'main',session:{dispatchFenced:true}},{executionTurnId:'turn'},'');
  assert.equal(saves.mock.callCount(),3, 'phase transition + dispatch + result');
  const fresh = new ExecutionStore(file); await fresh.load();
  assert.deepEqual(fresh.turn('turn','main')!.toolEvidence!.calls, [{name:'read',id:'one',state:'settled',input:{path:'a'},result:{content:['answer'],isError:false}}]);
});

test("legacy observed identity cannot be claimed after reopening", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-legacy-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  let store = new ExecutionStore(file); await store.load(); await store.beginTurn("turn", "main");
  await store.recordTurnToolEvent("turn", "main", { phase: "start", callId: "old", name: "write" });
  store = new ExecutionStore(file); await store.load();
  await assert.rejects(store.recordTurnToolDispatch("turn", "main", "old", "write", {}), /Conflicting/);
});
