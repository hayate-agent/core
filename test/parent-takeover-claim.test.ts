import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";

test('a decision recorded by Main is claimable only after its own takeover settles', async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'decision-takeover-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger'));await store.load();
 const child=await store.submit('room','job','inspect','sequential',1,{taskId:'task',original:'inspect',depth:0});
 const claim=await store.claim(child.id);await store.intent(child.id,claim.token!,'step:0','unsafe');
 await store.checkpoint(child.id,claim.token!,JSON.stringify({outcomes:[],assessment:{index:0,reply:'receipt'}}));
 await store.fail(child.id,claim.token!,'assessment-stalled');
 await store.beginTurn('turn','room',undefined,'task');
 await store.recordDecision('room',child.id,'proof','fresh evidence',()=>true);
 assert.equal(store.list()[0]!.status,'ready');assert.equal(store.list()[0]!.intent?.key,'step:0');
 const strategy={strategy:'sequential',version:1,replaySafe:false,reconcile:true};
 await assert.rejects(store.claim(child.id,strategy),/Parent is executing/);
 await store.settleTurn('turn','room',{outbox:[],consumed:[]});
 const next=await store.claim(child.id,strategy);assert.equal((await store.applyDecisions(child.id,next.token!))[0]!.state,'applied');
});
// A worker waiting on an external prerequisite (e.g. a CI run) used to keep the
// recorded steering pending forever: not queued at the takeover, never revisited.
async function waitingChild(t: import("node:test").TestContext, cause: 'prerequisite'|'ownership' = 'prerequisite') {
 const dir=await mkdtemp(path.join(os.tmpdir(),'waiting-takeover-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger'));await store.load();
 const child=await store.submit('room','job','inspect','sequential',1,{taskId:'task',original:'inspect',depth:0});
 const claim=await store.claim(child.id);await store.intent(child.id,claim.token!,'step:0','unsafe');
 await store.settleIntent(child.id,claim.token!,'step:0','CI #1406 running',JSON.stringify({outcomes:[],assessment:{index:0,reply:'CI #1406 running'}}));
 await store.fail(child.id,claim.token!,'assessment-waiting',{strategy:{version:1,replaySafe:false},assessmentHold:{step:0,state:'waiting',cause}});
 assert.equal(store.list()[0]!.diagnosticCode,'assessment-waiting');assert.equal(store.list()[0]!.status,'paused');
 return {store,child};
}
for(const cause of ['prerequisite','ownership'] as const) test('steering of a waiting worker during the parent turn is queued and consumed after it; cause='+cause,async t=>{
 const {store,child}=await waitingChild(t,cause);
 await store.beginTurn('turn','room',undefined,'task');
 await store.recordDecision('room',child.id,'check-ci','check the run now',()=>true);
 assert.equal(store.list()[0]!.status,'ready');
 await assert.rejects(store.claim(child.id),/Parent is executing/);
 await store.settleTurn('turn','room',{outbox:[],consumed:[]});
 const next=await store.claim(child.id);
 assert.equal((await store.applyDecisions(child.id,next.token!))[0]!.state,'applied');
 assert.equal(next.settledEffect?.result,'CI #1406 running','the settled report is retained, not replayed');
});
test('stranded steering of a waiting worker is reconciled, but never past a manual pause or an untrusted boundary',async t=>{
 const {store,child}=await waitingChild(t);
 await store.recordDecision('room',child.id,'check-ci','check the run now'); // legacy strand: recorded without a wake
 const held=store.list()[0]!;assert.equal(held.status,'paused');
 await store.reconcilePendingDecision(held,()=>false);assert.equal(store.list()[0]!.status,'paused');
 await store.reconcilePendingDecision(held,()=>true);assert.equal(store.list()[0]!.status,'ready');
 await store.control(child.id,'pause');
 await store.reconcilePendingDecision(store.list()[0]!,()=>true);
 assert.equal(store.list()[0]!.status,'paused');assert.equal(store.list()[0]!.diagnosticCode,'manual-pause');
});
test("parent takeover and worker claims are serialized and release on turn settlement", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  const child = await store.submit("room", "worker", "work", "direct", 1, { taskId: "task", original: "work", depth: 0 });
  await store.beginTurn("turn", "room", undefined, "task");
  await assert.rejects(store.claim(child.id), /Parent is executing/);
  const delegated = await store.submit("room", "new-worker", "independent subtask", "direct", 1, { taskId: "task", original: "work", depth: 0 });
  assert.equal((await store.claim(delegated.id)).status, "running", "new delegation is not captured by an old takeover");
  await store.beginTurn("turn", "room", undefined, "task"); // Crash replay must not seize newly delegated work.
  await store.control(delegated.id, "cancel");
  await store.stopTurn("turn", "room");
  await assert.rejects(store.claim(child.id), /Parent is executing/, "stop only signals cancellation; the turn may still be running");
  await store.settleTurn("turn", "room", { outbox: [], consumed: [] });
  const claimed = await store.claim(child.id);
  await assert.rejects(store.beginTurn("other", "room", undefined, "task"), /Worker currently executing/);
  await store.fail(child.id, claimed.token!, "worker-failed");
  await store.beginTurn("other", "room", undefined, "task");
  assert.equal(store.list()[0]!.status, "paused");
});

test("takeover fence survives restart and releases when its turn settles", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const child = await store.submit("room", "worker", "work", "direct", 1, { taskId: "task", original: "work", depth: 0 });
  await store.beginTurn("turn", "room", undefined, "task");
  const restored = new ExecutionStore(file); await restored.load();
  await restored.recordTurnToolDispatch("turn", "room", "call", "write", {});
  await restored.reconcileSettledTurns(new Set(["turn"]));
  assert.equal(restored.parentTakeoverActive(restored.list()[0]!), true);
  assert.equal(restored.assessmentDue(restored.list()[0]!), false);
  await assert.rejects(restored.claim(child.id), /Parent is executing/);
  await restored.settleTurn("turn", "room", { outbox: [], consumed: [] });
  assert.equal(restored.assessmentDue(restored.list()[0]!), true);
  assert.equal((await restored.claim(child.id)).status, "running");
});

test("restart retains unresolved evidence without retaining an orphan takeover fence", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-unresolved-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const order = await store.enrollTask("room", "order", "work", "order", "operator");
  const child = await store.submit("room", "worker", "work", "direct", 1, { taskId: order.id, original: "work", depth: 0 });
  await store.beginTurn("turn", "room", undefined, order.id, false, order);
  await store.recordTurnToolDispatch("turn", "room", "call", "write", {});
  await assert.rejects(store.claim(child.id), /Parent is executing/);
  const restored = new ExecutionStore(file); await restored.load();
  await restored.reconcileSettledTurns(new Set());
  assert.deepEqual(restored.unresolvedOrderActions(order.id), [{ turnId: "turn", id: "call", name: "write", state: "unknown" }]);
  assert.equal(restored.parentTakeoverActive(restored.list()[0]!), false);
  assert.equal(restored.assessmentDue(restored.list()[0]!), true);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.unresolvedOrderActions(order.id), [{ turnId: "turn", id: "call", name: "write", state: "unknown" }]);
  assert.equal((await reopened.claim(child.id)).status, "running");
});

for (const pending of [false, true]) test(`worker-owned nested takeover after recovery (pending=${pending})`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nested-takeover-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const owner = await store.submit("room", "owner", "work", "direct");
  const claimed = await store.claim(owner.id);
  await store.intent(owner.id, claimed.token!, "effect", "unsafe");
  const session = `dispatch:${owner.id}:${claimed.token}`;
  const child = await store.submit(session, "child", "work", "direct", 1, { taskId: "nested", original: "work", depth: 1 });
  await store.beginTurn("nested-turn", session, undefined, "nested");
  await store.recordTurnToolDispatch("nested-turn", session, "call", "write", {});

  const restored = new ExecutionStore(file); await restored.load();
  await restored.reconcileSettledTurns(new Set(pending ? ["nested-turn"] : []));
  assert.equal(restored.parentTakeoverActive(restored.list().find(task => task.id === child.id)!), true);
  await restored.recover(new Map(), undefined, undefined, task => task.id === owner.id);
  const reopened = new ExecutionStore(file); await reopened.load();
  const turn = reopened.turn("nested-turn", session)!;
  assert.equal(turn.toolEvidence?.calls[0]?.state, "unknown");
  assert.equal(reopened.list().find(task => task.id === owner.id)?.intent?.key, "effect");
  const nested = reopened.list().find(task => task.id === child.id)!;
  assert.equal(reopened.parentTakeoverActive(nested), pending);
  assert.equal(reopened.assessmentDue(nested), !pending);
  if (pending) await assert.rejects(reopened.claim(child.id), /Parent is executing/);
  else assert.equal((await reopened.claim(child.id)).status, "running");
});

test("a stopped takeover remains fenced until restart removes its orphaned turn", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-stop-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const child = await store.submit("room", "worker", "work", "direct", 1, { taskId: "task", original: "work", depth: 0 });
  await store.beginTurn("turn", "room", undefined, "task");
  await store.stopTurn("turn", "room");
  await assert.rejects(store.claim(child.id), /Parent is executing/);
  const restored = new ExecutionStore(file); await restored.load();
  await restored.reconcileSettledTurns(new Set());
  assert.equal(restored.turn("turn", "room"), undefined);
  assert.equal((await restored.claim(child.id)).status, "running");
});

test("replayed turn no longer classified as takeover releases its prior fence", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-reclassified-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const child = await store.submit("room", "worker", "work", "direct", 1, { taskId: "task", original: "work", depth: 0 });
  await store.beginTurn("turn", "room", undefined, "task");
  const restored = new ExecutionStore(file); await restored.load();
  await restored.reconcileSettledTurns(new Set(["turn"]));
  await restored.beginTurn("turn", "room");
  assert.equal(restored.parentTakeoverActive(restored.list()[0]!), false);
  assert.equal((await restored.claim(child.id)).status, "running");
});

test("a failed turn releases its fence without discarding the durable turn", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  const child = await store.submit("room", "worker", "work", "direct", 1, { taskId: "task", original: "work", depth: 0 });
  await store.beginTurn("turn", "room", undefined, "task");
  await store.releaseTurnTakeover("turn", "room");
  assert.equal(store.turn("turn", "room")?.state, "running");
  const claimed = await store.claim(child.id);
  await assert.rejects(store.beginTurn("turn", "room", undefined, "task"), /Worker currently executing/);
  await store.fail(child.id, claimed.token!, "worker-failed");
  await store.beginTurn("turn", "room", undefined, "task");
  assert.equal(store.parentTakeoverActive(store.list()[0]!), true);
});

test("restart retains the original takeover snapshot without capturing new delegates", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-snapshot-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "executions.json");
  const initial = new ExecutionStore(file); await initial.load();
  const dependency = { taskId: "task", original: "work", depth: 0 };
  const old = await initial.submit("room", "old", "work", "direct", 1, dependency);
  await initial.beginTurn("turn", "room", undefined, "task");
  const delegated = await initial.submit("room", "new", "other work", "direct", 1, dependency);
  const restored = new ExecutionStore(file); await restored.load();
  await restored.reconcileSettledTurns(new Set(["turn"]));
  await restored.beginTurn("turn", "room", undefined, "task");
  await assert.rejects(restored.claim(old.id), /Parent is executing/);
  assert.equal((await restored.claim(delegated.id)).status, "running");
  await restored.reconcileSettledTurns(new Set());
  assert.equal((await restored.claim(old.id)).status, "running", "orphaned turn no longer owns the old execution");
});

test("a take-over claim and retry claim cannot both win concurrently", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "takeover-race-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  const child = await store.submit("room", "worker", "work", "direct", 1, { taskId: "task", original: "work", depth: 0 });
  const results = await Promise.allSettled([store.beginTurn("turn", "room", undefined, "task"), store.claim(child.id)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
});
