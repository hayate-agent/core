import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

async function setup(t: import("node:test").TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "parallel-chat-"));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  const runtime = new FakeRuntime();
  const options = { runtime, executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true } };
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { store, runtime, options };
}

for (const fault of ["checkpoint", "ledger", "none"]) test(`plain chat waits for both durable stores: ${fault}`, {timeout: 10000}, async t => {
  const { store, runtime, options } = await setup(t);
  const checkpoint = Promise.withResolvers<void>(), admitted = Promise.withResolvers<void>();
  let hooks = 0;
  const host = new Harness({ ...options, beforeTurn: async () => { hooks++; } });
  t.after(() => host.stop(0));
  host.addChannel(new MemoryChannel());
  const begin = store.beginTurn.bind(store);
  t.mock.method(store, "beginTurn", async (...args: Parameters<typeof begin>) => {
    if (fault !== "ledger") await begin(...args);
    admitted.resolve();
    if (fault === "ledger") throw Error("admission failure");
  });
  const s = host.state("mem:room1");
  host.onStateChange = async () => { if (s.current?.started) await checkpoint.promise; };
  s.queue.push({...msg("check"), id:"one"});
  const pump = host["pump"](s);
  await admitted.promise;
  assert.equal(hooks, 0); assert.equal(runtime.opened.length, 0);
  const id = s.current!.executionTurnId!;
  if (fault !== "ledger") assert.equal(store.turn(id, s.key)?.preEffect, true);
  if (fault === "checkpoint") checkpoint.reject(Error("checkpoint failure")); else checkpoint.resolve();
  await pump;
  assert.equal(hooks, fault === "none" ? 1 : 0);
  assert.equal(runtime.opened.length, hooks);
  if (fault !== "none") assert.equal(host.pendingInputs()[0]?.executionTurnId, id);
});

test("routing cannot submit work while the progress baseline is pending", {timeout:10000}, async t => {
  const { runtime, options } = await setup(t);
  const baseline = Promise.withResolvers<string>(), bound = Promise.withResolvers<void>();
  const session = await runtime.open("mem:room1");
  runtime.open = async () => session;
  Object.assign(session, { dispatchFenced:true, bindRecoveryTurn:async () => { bound.resolve(); } });
  let routed = 0;
  const host = new Harness({ ...options, progressEvidence: async () => baseline.promise,
    routeWork: async () => { routed++; return "accepted"; } });
  t.after(() => host.stop(0));
  host.addChannel(new MemoryChannel()); host.onStateChange = async () => {};
  await host.accept({...msg("read"), id:"one", operatorSurface:true});
  await bound.promise; await new Promise(resolve => setImmediate(resolve));
  assert.equal(routed,0);
  baseline.resolve("before"); await host.drained(); assert.equal(routed,1);
});

test("fenced chat overlaps inference with baseline but never allows a tool ahead of it", {timeout:10000}, async t => {
  const { store, runtime, options } = await setup(t);
  const baseline = Promise.withResolvers<string>(), dispatched = Promise.withResolvers<void>();
  const session = await runtime.open("mem:room1");
  runtime.open = async () => session;
  Object.assign(session, { dispatchFenced:true });
  let ran = false;
  const call = {callId:"id", name:"read"};
  session.prompt = async (_, opts) => {
    const gate = opts!.beforeToolDispatch!({...call, input:{}});
    dispatched.resolve(); await gate; ran = true;
    await opts!.afterToolExecution!({...call,result:[],isError:false});
    return "done";
  };
  const host = new Harness({ ...options, progressEvidence: async () => baseline.promise });
  t.after(() => host.stop(0));
  host.addChannel(new MemoryChannel()); host.onStateChange = async () => {};
  await host.accept({...msg("read"), id:"one"});
  await dispatched.promise;
  await new Promise(resolve => setImmediate(resolve)); await store.drain();
  const id = host.state("mem:room1").current!.executionTurnId!;
  assert.equal(store.turn(id, "mem:room1")?.toolEvidence?.calls[0]?.state, "pending");
  assert.equal(ran,false);
  baseline.resolve("before"); await host.drained(); assert.equal(ran,true);
});
