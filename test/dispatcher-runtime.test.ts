import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyValidatorRegistry } from "./completion-selected.js";
import { DispatcherRuntime } from "../src/dispatcher-runtime.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";
import { ExecutionStore } from "../src/execution.js";
import { Dispatcher } from "../src/dispatcher.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
function gate() {
  let resolve!: () => void;
  return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() };
}
test("recovery after settled direct turn reuses result without another worker", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatch-gap-"));
  let dispatcher: Dispatcher | undefined;
  t.after(async () => { await dispatcher?.stop(); await rm(home, { recursive: true, force: true }); });
  const file = path.join(home, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("p", "r", "create external resource", "direct");
  const running = await store.claim(task.id);
  let calls = 0;
  let bridge!: DispatcherRuntime;
  const harness = { accept: async (input: { replyTo: { target: string } }) => {
    calls++;
    await bridge.channel.send({ channel: "dispatch", target: input.replyTo.target }, "created resource 123");
  } } as unknown as Harness;
  bridge = new DispatcherRuntime(harness, store, undefined, undefined, legacyValidatorRegistry());
  const answer = await bridge.strategy.execute(running, {
    signal: new AbortController().signal,
    intent: (key, replay) => store.intent(task.id, running.token!, key, replay),
    checkpoint: value => store.checkpoint(task.id, running.token!, value),
    settleIntent: (key, result, checkpoint) => store.settleIntent(task.id, running.token!, key, result, checkpoint),
  });
  assert.equal(answer, "created resource 123");
  // Crash boundary: intentionally do not call complete().
  const restored = new ExecutionStore(file); await restored.load();
  assert.equal(restored.list()[0]!.status, "running");
  assert.equal(restored.list()[0]!.intent, undefined);
  const newBridge = new DispatcherRuntime(harness, restored, undefined, undefined, legacyValidatorRegistry());
  const result = gate();
  dispatcher = new Dispatcher(restored, newBridge.strategy, 1, async event => {
    if (event.type === "result") { assert.equal(event.text, answer); result.resolve(); }
  }, error => { throw error; });
  await dispatcher.start(); await result.promise;
  assert.equal(calls, 1);
  assert.equal(restored.list()[0]!.status, "completed");
});

test("stalled dispatcher reconciles retained unsafe intent before a single recovery worker", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatch-stall-recovery-"));
  let dispatcher: Dispatcher | undefined;
  t.after(async () => { await dispatcher?.stop(); await rm(home, { recursive: true, force: true }); });
  let now = Date.now();
  const store = new ExecutionStore(path.join(home, "ledger.json"), { now: () => now }); await store.load();
  let calls = 0, reconciliations = 0, externalEffects = 0;
  const result = gate(); const stalled = gate();
  let bridge!: DispatcherRuntime;
  const harness = {
    accept: async (input: { text: string; replyTo: { target: string } }) => {
      calls++;
      if (calls === 1) { externalEffects++; return; }
      assert.match(input.text, /RECOVERY:/);
      assert.equal(reconciliations, 1);
      await bridge.channel.send({ channel: "dispatch", target: input.replyTo.target }, "existing effect confirmed");
    },
    stopConversation: async () => {}, waitForSessionIdle: async () => {},
    reconcileSession: async () => { reconciliations++; },
  } as unknown as Harness;
  bridge = new DispatcherRuntime(harness, store, undefined, undefined, legacyValidatorRegistry(), undefined, 10);
  dispatcher = new Dispatcher(store, bridge.strategy, 1, async event => {
    if (event.type === "status" && event.automaticRetryAt) stalled.resolve();
    if (event.type === "result") result.resolve();
  }, error => { assert.match(String(error), /stalled/); });
  await dispatcher.start();
  await dispatcher.submit("parent", "once", "create resource");
  await stalled.promise;
  const held = store.list()[0]!;
  assert.equal(held.intent?.replay, "unsafe");
  assert.equal(held.workerRetry?.attempts, 1);
  assert.equal(calls, 1);
  now = held.workerRetry!.nextAt;
  await dispatcher.kick(); await result.promise;
  assert.equal(calls, 2);
  assert.equal(reconciliations, 1);
  assert.equal(externalEffects, 1);
  assert.equal(store.list()[0]!.status, "completed");
});

test("Harness recovery never independently replays ledger-owned worker turns", async () => {
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60000, busyMode: "queue",
    externallyRecoveredSession: key => key.startsWith("dispatch:") });
  const input = { id: "old-worker", sessionKey: "dispatch:task:old-token", source: "api" as const, text: "unsafe action", started: true };
  harness.restoreSessions([{ key: input.sessionKey, task: { id: "worker-task", state: "active", original: "unsafe action", next: "repeat action", depth: 0 } } as never]);
  harness.restorePending([input, { id: "operator", sessionKey: "api:operator", source: "api", text: "hello" }]);
  await harness.recoverTasks();
  assert.deepEqual(harness.pendingInputs().map(item => item.id), ["operator"]);
  assert.equal(harness.sessions.get(input.sessionKey)!.queue.length, 0);
});

test("stalled runtime execution stops but retains ownership until the pump settles", async () => {
  const stopped = gate(); const idle = gate();
  const harness = {
    accept: async () => {},
    stopConversation: async () => { stopped.resolve(); },
    waitForSessionIdle: async () => { await idle.promise; },
  } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry(), undefined, 10);
  const abort = new AbortController();
  let settled = false;
  const execution = bridge.strategy.execute({ id: "task", token: "token", input: "work" } as never, {
    signal: abort.signal, intent: async () => {}, checkpoint: async () => {}, settleIntent: async () => {},
  });
  const checked = assert.rejects(execution, /stalled/).then(() => { settled = true; });
  await stopped.promise;
  assert.equal(settled, false);
  idle.resolve(); await checked;
});

test("successful pages and different failures interrupt error streaks even in long turns", async () => {
  let stops = 0;
  const harness = { accept: async () => {}, stopConversation: async () => { stops++; }, waitForSessionIdle: async () => {} } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore);
  const key = "task:token", to = { channel: "dispatch", target: key };
  const run = bridge.runTurn({ signal: new AbortController().signal } as never, key, "input", "work", {});
  for (let i = 0; i < 1000; i++) {
    for (const phase of ["start", "end"] as const) bridge.channel.turnEvent!(to, {
      type: "tool", phase, callId: String(i), name: "read", error: i % 8 !== 0,
      detail: i % 4 === 0 ? "another outcome" : "not found",
    }, {sessionKey: "dispatch:" + key} as never);
  }
  await bridge.channel.send(to, "verified");
  assert.equal(await run, "verified");
  assert.equal(stops, 0);
});

test("a busy profiled worker receives bounded in-turn checkpoints, never a replacement", async () => {
  const key = "task:token", sessionKey = "dispatch:" + key, to = {channel:"dispatch",target:key};
  const messages: string[] = [], diagnostics: string[] = [];
  const live = {current:{id:"input"},session:{steer:async (text:string) => {messages.push(text);}}};
  const harness = {accept:async () => {}, sessions:new Map([[sessionKey,live]])} as unknown as Harness;
  const row = {id:"task",token:"token",status:"running",parent:"parent",plannedRoute:{}};
  const bridge = new DispatcherRuntime(harness, {list:()=>[row]} as unknown as ExecutionStore);
  bridge.planAllowed = () => true;
  const run = bridge.runTurn({signal:new AbortController().signal,workerDiagnostic:async (s:string)=>{diagnostics.push(s);}} as never,
    key,"input","work",{model:"p/test"});
  const calls = (count:number,name:string) => {
    for(let i=0;i<count;i++) for(const phase of ["start","end"] as const)
      bridge.channel.turnEvent!(to,{type:"tool",phase,name,callId:String(i)},{sessionKey} as never);
  };
  calls(30,"read"); calls(1,"edit"); calls(31,"bash");
  assert.equal(messages.length,0);
  calls(1,"read");
  assert.equal(messages.length,1);
  live.current.id="different"; calls(50,"read");
  assert.equal(messages.length,1);
  live.current.id="input"; calls(100,"bash");
  await bridge.channel.send(to,"retained");
  assert.equal(await run,"retained");
  assert.equal(messages.length,2);
  assert.match(messages[1]!,/STEP-STATUS/);
  assert.equal(diagnostics.length,2);
});

test("slow sequential checkpoint waits for a settled batch and live ownership, then requests only one report", async t => {
  const key = "task:token", sessionKey = "dispatch:" + key, to = {channel:"dispatch",target:key};
  let reports = 0, now = Date.now();
  t.mock.method(Date, "now", () => now);
  const live = {current:{id:"input"},session:{requestStepReport:()=>{reports++;return true;}}};
  const harness = {accept:async () => {}, sessions:new Map([[sessionKey,live]])} as unknown as Harness;
  const row = {id:"task",token:"token",status:"running",parent:"parent",parentStopped:false};
  const bridge = new DispatcherRuntime(harness, {list:()=>[row]} as unknown as ExecutionStore);
  const run = bridge.runTurn({signal:new AbortController().signal} as never,
    key,"input","work",{model:"p/test"},{assessStep:true});
  const tool = (callId:string, phase:"start" | "end") =>
    bridge.channel.turnEvent!(to,{type:"tool",phase,name:"read",callId},{sessionKey} as never);
  const read = (id:string) => { tool(id,"start"); tool(id,"end"); };
  read("1"); read("2"); read("3");
  assert.equal(reports,0);
  now += 300_000;
  tool("4","start"); read("5");
  assert.equal(reports,0);
  row.parentStopped = true;
  tool("4","end");
  assert.equal(reports,0);
  row.parentStopped = false;
  live.current.id = "new"; read("6");
  assert.equal(reports,0);
  live.current.id = "input"; read("7"); read("8");
  assert.equal(reports,1);
  await bridge.channel.send(to,"retained");
  assert.equal(await run,"retained");
});

test("completed worker disarms the stall timer", async () => {
  let stops = 0;
  let bridge!: DispatcherRuntime;
  const harness = {
    accept: async (input: { replyTo: { target: string } }) => {
      await bridge.channel.send({ channel: "dispatch", target: input.replyTo.target }, "done");
    },
    stopConversation: async () => { stops++; }, waitForSessionIdle: async () => {},
  } as unknown as Harness;
  bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry(), undefined, 20);
  assert.equal(await bridge.runTurn({ signal: new AbortController().signal } as never, "task:token", "input", "work", {}), "done");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(stops, 0);
});

test("observed worker progress extends the stall deadline", async () => {
  const accepted = gate(); const stopped = gate();
  const harness = { accept: async () => { accepted.resolve(); }, stopConversation: async () => { stopped.resolve(); }, waitForSessionIdle: async () => {} } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry(), undefined, 100);
  const checked = assert.rejects(bridge.runTurn({ signal: new AbortController().signal } as never, "task:token", "input", "work", {}), /stalled/);
  await accepted.promise;
  await new Promise(resolve => setTimeout(resolve, 60));
  bridge.channel.turnEvent!({ channel: "dispatch", target: "task:token" }, { type: "tool_progress", name: "bash", callId: "call-1" }, { sessionKey: "dispatch:task:token" } as never);
  await new Promise(resolve => setTimeout(resolve, 60));
  let fired = false; void stopped.promise.then(() => { fired = true; });
  await Promise.resolve(); assert.equal(fired, false);
  await stopped.promise; await checked;
});

test("silent concurrent tools suspend the watchdog until the last tool ends", async () => {
  const accepted = gate(); const stopped = gate();
  let stops = 0;
  const harness = {
    accept: async () => { accepted.resolve(); },
    stopConversation: async () => { stops++; stopped.resolve(); },
    waitForSessionIdle: async () => {},
  } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry(), undefined, 40);
  const checked = assert.rejects(bridge.runTurn({ signal: new AbortController().signal } as never, "task:token", "input", "work", {}), /stalled/);
  await accepted.promise;
  const emit = (event: Parameters<NonNullable<typeof bridge.channel.turnEvent>>[1]) =>
    bridge.channel.turnEvent!({ channel: "dispatch", target: "task:token" }, event, { sessionKey: "dispatch:task:token" } as never);
  emit({ type: "tool", phase: "start", name: "bash", callId: "one" });
  emit({ type: "tool", phase: "start", name: "read" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(stops, 0);
  emit({ type: "tool", phase: "end", name: "bash", callId: "one" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(stops, 0);
  emit({ type: "tool", phase: "end", name: "read" });
  await stopped.promise; await checked;
  assert.equal(stops, 1);
});

test("silent tool and slow cancellation produce durable diagnostics without releasing the owner", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatch-diagnostic-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "diagnostic", "work", "direct");
  const claim = await store.claim(task.id); const token = claim.token!;
  const key = `${task.id}:${token}`;
  await store.workerSession(task.id, token, `dispatch:${key}`);
  const waitForDiagnostic = async (pattern: RegExp) => {
    const deadline = Date.now() + 10_000;
    while (!store.events().some(event => pattern.test(event.text)) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(store.events().some(event => pattern.test(event.text)), `missing diagnostic: ${pattern}`);
  };
  const accepted = gate(); const idle = gate(); const idleEntered = gate();
  let starts = 0; let stops = 0;
  const harness = {
    accept: async () => { starts++; accepted.resolve(); },
    stopConversation: async () => { stops++; },
    waitForSessionIdle: async () => { idleEntered.resolve(); await idle.promise; },
  } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, store, undefined, undefined, legacyValidatorRegistry(), undefined, 30);
  const abort = new AbortController();
  const checked = assert.rejects(bridge.runTurn({ signal: abort.signal, workerDiagnostic: (text: string) => store.workerDiagnostic(task.id, token, text) } as never, key, "input", "work", {}), /interrupted/);
  await accepted.promise;
  bridge.channel.turnEvent!({ channel: "dispatch", target: key }, { type: "tool", phase: "start", name: "bash" }, { sessionKey: `dispatch:${key}` } as never);
  await waitForDiagnostic(/Suspected worker inactivity/);
  assert.equal(stops, 0);
  assert.equal(store.list()[0]!.status, "running");
  await store.control(task.id, "cancel"); abort.abort(); await idleEntered.promise;
  await waitForDiagnostic(/cancellation has not settled/);
  let done = false; void checked.then(() => { done = true; }); await Promise.resolve();
  assert.equal(done, false); assert.equal(starts, 1); assert.equal(stops, 1);
  const restored = new ExecutionStore(file); await restored.load();
  assert.equal(restored.list()[0]!.status, "cancelled");
  assert.ok(restored.events().some(event => /cancellation has not settled/.test(event.text)));
  idle.resolve(); await checked;
  const count = store.events().length;
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(store.events().length, count);
});

test("missing tool IDs match by name without ending other calls", async () => {
  const accepted = gate(); let stops = 0;
  const harness = { accept: async () => { accepted.resolve(); }, stopConversation: async () => { stops++; }, waitForSessionIdle: async () => {} } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry(), undefined, 40);
  const result = bridge.runTurn({ signal: new AbortController().signal } as never, "task:token", "input", "work", {});
  await accepted.promise;
  const to = { channel: "dispatch", target: "task:token" };
  const input = { sessionKey: "dispatch:task:token" } as never;
  bridge.channel.turnEvent!(to, { type: "tool", phase: "start", name: "read" }, input);
  bridge.channel.turnEvent!(to, { type: "tool", phase: "start", name: "bash", callId: "other" }, input);
  bridge.channel.turnEvent!(to, { type: "tool", phase: "end", name: "read", callId: "late-id" }, input);
  bridge.channel.turnEvent!(to, { type: "tool", phase: "end", name: "read" }, input);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(stops, 0);
  await bridge.channel.send(to, "done");
  assert.equal(await result, "done");
});

test("stall during accept retains ownership until accept and stop settle", async () => {
  const accepting = gate(); const releaseAccept = gate(); const stopped = gate();
  const harness = {
    accept: async () => { accepting.resolve(); await releaseAccept.promise; },
    stopConversation: async () => { stopped.resolve(); },
    waitForSessionIdle: async () => {},
  } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry(), undefined, 10);
  let settled = false;
  const checked = assert.rejects(bridge.runTurn({ signal: new AbortController().signal } as never, "task:token", "input", "work", {}), /stalled/)
    .then(() => { settled = true; });
  await accepting.promise; await stopped.promise;
  assert.equal(settled, false);
  releaseAccept.resolve(); await checked;
});

test("terminal result racing a stall retains ownership until the pump settles", async () => {
  const accepted = gate(); const stopped = gate(); const idle = gate();
  const harness = {
    accept: async () => { accepted.resolve(); },
    stopConversation: async () => { stopped.resolve(); },
    waitForSessionIdle: async () => { await idle.promise; },
  } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry(), undefined, 10);
  let settled = false;
  const checked = assert.rejects(bridge.runTurn({ signal: new AbortController().signal } as never, "task:token", "input", "work", {}), /stalled/)
    .then(() => { settled = true; });
  await accepted.promise; await stopped.promise;
  await bridge.channel.send({ channel: "dispatch", target: "task:token" }, "finished");
  assert.equal(settled, false);
  idle.resolve(); await checked;
});

test("cancelled runtime execution waits for stop and actual pump settlement", async () => {
  const accepted = gate(); const stopEntered = gate(); const stopRelease = gate();
  const idleEntered = gate(); const idleRelease = gate();
  const harness = {
    accept: async () => { accepted.resolve(); },
    stopConversation: async () => { stopEntered.resolve(); await stopRelease.promise; },
    waitForSessionIdle: async () => { idleEntered.resolve(); await idleRelease.promise; },
  } as unknown as Harness;
  const bridge = new DispatcherRuntime(harness, {} as ExecutionStore, undefined, undefined, legacyValidatorRegistry());
  const abort = new AbortController();
  let settled = false;
  const execution = bridge.strategy.execute({ id: "task", token: "token", input: "work" } as never, {
    signal: abort.signal, intent: async () => {}, checkpoint: async () => {}, settleIntent: async () => {},
  });
  const checked = assert.rejects(execution, /interrupted/).then(() => { settled = true; });
  await accepted.promise; abort.abort(); await stopEntered.promise;
  assert.equal(settled, false);
  stopRelease.resolve(); await idleEntered.promise;
  assert.equal(settled, false);
  idleRelease.resolve(); await checked;
});
