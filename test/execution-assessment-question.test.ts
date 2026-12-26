import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExecutionStore } from "../src/execution.js";
import { PartitionedJson } from "../src/partitioned-json.js";

test('a pre-fix routed worker stall reaches Main once without claiming the worker',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'route-stall-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const file=path.join(home,'ledger');const store=new ExecutionStore(file);await store.load();
 const taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask('parent',taskId,'inspect','start','operator',1,true);
 const route={version:1 as const,main:'p/main',validator:'p/review',planner:'p/plan',workers:['p/plan','p/worker']};
 const task=await store.submit('parent','req','inspect','sequential',1,{taskId,taskRef,depth:0,original:'inspect'},undefined,undefined,undefined,route);
 const claim=await store.claim(task.id);await store.intent(task.id,claim.token!,'step:0','unsafe');
 const strategy={version:1,replaySafe:false,reconcile:true};
 await store.fail(task.id,claim.token!,'worker-stalled',{strategy,stalledTool:'read'});
 const storage=new PartitionedJson(file,{executions:1,events:1,turns:1,waitAuthorityDenials:1});const data=await storage.load();
 delete (data!.executions as any[])[0].stallRoutingSession;data!.events=[];await storage.save(data!,true);
 const fresh=new ExecutionStore(file);await fresh.load();const strategies=new Map([['sequential',strategy]]);
 await fresh.recover(strategies);const notices=fresh.events().filter(x=>x.type==='assessment-stalled');assert.equal(notices.length,1);
 await fresh.ack(notices[0]!.id);await fresh.recover(strategies);assert.equal(fresh.events().length,0);
 const held=fresh.list()[0]!;assert.equal(held.status,'blocked');assert.equal(held.intent?.replay,'unsafe');assert.equal(held.recoveryGrant,undefined);
});
test('an answered worker question cannot suppress a later Main handoff; restart repairs it once',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'answered-stall-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const file=path.join(home,'ledger');const store=new ExecutionStore(file);await store.load();
 const ref=await store.enrollTask('parent','job','inspect','start','operator',undefined,true);
 const task=await store.submit('parent','req','inspect','sequential',1,{taskId:'job',taskRef:ref,depth:0,original:'inspect'});
 const id=task.id,key='step:'+task.id+':0:simple',first=await store.claim(id);await store.workerSession(id,first.token!,'dispatch:'+id+':'+first.token);
 await store.intent(id,first.token!,key,'unsafe');await store.ask(id,first.token!,'Which source?',false,false,{intentKey:key,report:'question'});
 await store.answer('parent',id,store.list()[0]!.question!.id,'staging',true,undefined,ref);
 const next=await store.claim(id);await store.intent(id,next.token!,key,'unsafe');
 await store.checkpoint(id,next.token!,JSON.stringify({outcomes:[],assessment:{index:0,reply:'read staging',receipt:{gap:'missing receipt'}}}));
 await store.fail(id,next.token!,'assessment-stalled');
 const events=store.events().filter(e=>e.type==='assessment-stalled');assert.equal(events.length,1);
 assert.match(store.assessmentStalledText(store.list()[0]!),/missing receipt/);
 const storage=new PartitionedJson(file,{executions:1,events:1,turns:1,waitAuthorityDenials:1});const data=await storage.load();
 delete (data!.executions as any[])[0].assessmentStalledEventId;data!.events=[];await storage.save(data!,true);
 const fresh=new ExecutionStore(file);await fresh.load();await fresh.recover(new Map());await fresh.recover(new Map());
 assert.equal(fresh.events().filter(e=>e.type==='assessment-stalled').length,1);assert.equal(fresh.list()[0]!.status,'blocked');
 assert.equal(fresh.list()[0]!.question!.answer,'staging');
});

test('a full applied steering window notifies the coordinator once without granting a worker replay',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'decision-window-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(home,'ledger.json'));await store.load();
 const {id}=await store.submit('parent','request','integration','sequential',1,{taskId:'turn:rollout',depth:0,original:'roll out'});
 const {token}=await store.claim(id);
 for(let i=0;i<3;i++)await store.recordDecision('parent',id,'receipt'+i,'a'.repeat(4000));
 await store.applyDecisions(id,token!);
 await store.intent(id,token!,'merge','unsafe');
 await store.checkpoint(id,token!,JSON.stringify({outcomes:[],assessment:{index:0,reply:'merged; verify',receipt:{gap:'verify'}}}));
 await store.fail(id,token!,'assessment-stalled');
 await store.ack(store.events().find(e=>e.type==='assessment-stalled')!.id);
 await store.recover(new Map());
 const notice=store.events().find(e=>e.type==='assessment-stalled')!;
 assert.ok(notice);assert.match(store.assessmentStalledText(store.list()[0]!),/plugin_dispatch_decisions/);
 await store.ack(notice.id);await store.recover(new Map());
 assert.ok(!store.events().some(e=>e.type==='assessment-stalled'));
 assert.equal(store.list()[0]!.status,'blocked');assert.equal(store.list()[0]!.intent?.key,'merge');
});
test("a stalled sequential assessment without a question reaches its parent once, without replay", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "stalled-no-question-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "request", "integration", "sequential", 1,
    { taskId: "turn:rollout", depth: 0, original: "roll out" });
  const claim = await store.claim(task.id);
  await store.intent(task.id, claim.token!, "merge", "unsafe");
  const checkpoint = JSON.stringify({ outcomes: [], assessment: { index: 0, reply: "merged; review receipt missing" } });
  await store.checkpoint(task.id, claim.token!, checkpoint);
  await store.fail(task.id, claim.token!, "assessment-stalled");
  const notices = store.events().filter(e => e.type === "assessment-stalled");
  assert.equal(notices.length, 1);
  const eventId = notices[0]!.id;
  const input = { id: `dispatch-event:${eventId}`, source: "host" as const, sessionKey: "parent",
    text: store.assessmentStalledText(store.list()[0]!), hostEvent: { executionId: task.id, assessmentStalled: { eventId } } };
  assert.equal(store.assessmentStalledAllowed(input), true);
  assert.equal(store.assessmentStalledAllowed({ ...input, sessionKey: "other" }), false);
  assert.equal(store.assessmentStalledAllowed({ ...input, text: "repeat merge" }), false);
  const pending = new ExecutionStore(file); await pending.load(); await pending.recover(new Map());
  assert.deepEqual(pending.events().filter(e => e.type === "assessment-stalled").map(e => e.id), [eventId]);
  await pending.ack(eventId);
  const fresh = new ExecutionStore(file); await fresh.load(); await fresh.recover(new Map());
  assert.equal(fresh.events().some(e => e.type === "assessment-stalled"), false);
  assert.equal(fresh.assessmentStalledAllowed(input), true);
  assert.equal(fresh.list()[0]!.status, "blocked");
  assert.equal(fresh.list()[0]!.intent?.key, "merge");
  assert.equal(fresh.list()[0]!.checkpoint, checkpoint);
  // Pre-upgrade holds must not all generate new Main turns on deployment.
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = await storage.load();
  delete (data!.executions as any[])[0].assessmentStalledEventId;
  await storage.save(data!, true);
  const legacy = new ExecutionStore(file); await legacy.load(); await legacy.recover(new Map());
  assert.equal(legacy.events().some(e => e.type === "assessment-stalled"), false);
  assert.equal(legacy.assessmentStalledAllowed(input), false);
});

for (const legacy of [false, true]) test("steering supersedes the handoff only on a changed report, legacy=" + legacy, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "stalled-steering-"));
  t.after(() => rm(home, {recursive:true, force:true}));
  const file = path.join(home, "executions.json");
  let store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent","req","fix","sequential",1,{taskId:"t",depth:0,original:"fix"});
  const stall = async (reply: string, attempts: number) => {
    const claim = await store.claim(task.id, {strategy: "sequential", version: 1, replaySafe: false, reconcile: true});
    await store.applyDecisions(task.id, claim.token!);
    if (!claim.intent) await store.intent(task.id, claim.token!, "effect", "unsafe");
    await store.checkpoint(task.id, claim.token!, JSON.stringify({ outcomes: [], assessment: {index:0,reply,attempts} }),
      undefined, undefined, "report");
    await store.fail(task.id, claim.token!, "assessment-stalled");
    return store.list()[0]!.assessmentStalledEventId!;
  };
  const first = await stall("previous", 1);
  await store.ack(first);
  if (legacy) {
    const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
    const data = (await storage.load())!;
    delete (data.executions as any[])[0].assessmentStalledReportHash;
    await storage.save(data, true);
  }
  store = new ExecutionStore(file); await store.load(); await store.recover(new Map());
  await store.recordDecision("parent", task.id, "inspect", "inspect previous", () => true);
  assert.equal(await stall("previous", 2), first);
  assert.equal(store.events().filter(e => e.type === "assessment-stalled").length, 0);
  await store.recordDecision("parent", task.id, "correct", "correct defect", () => true);
  const second = await stall("corrected", 1);
  assert.notEqual(second, first);
  assert.deepEqual(store.events().filter(e => e.type === "assessment-stalled").map(e => e.id), [second]);
  const input = (eventId: string) => ({ id: "dispatch-event:" + eventId, source: "host" as const, sessionKey: "parent",
    text: store.assessmentStalledText(store.list()[0]!), hostEvent: { executionId: task.id, assessmentStalled: {eventId} } });
  assert.equal(store.assessmentStalledAllowed(input(first)), false);
  assert.equal(store.assessmentStalledAllowed(input(second)), true);
  await store.ack(second);
  const reload = new ExecutionStore(file); await reload.load(); await reload.recover(new Map());
  assert.equal(reload.events().some(e => e.type === "assessment-stalled"), false);
});

for (const freshReport of [false, true]) test("reconciled hold: only a newer report reaches Main once across restart, fresh=" + freshReport, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "reconciled-report-"));
  t.after(() => rm(home, {recursive:true, force:true}));
  const file = path.join(home, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent","req","fix","sequential",1,{taskId:"t",depth:0,original:"fix"});
  const claim = await store.claim(task.id);
  await store.intent(task.id, claim.token!, "effect", "unsafe");
  const checkpoint = JSON.stringify({ outcomes: [], assessment: {index:0,reply:"connector verified; reload outstanding"} });
  await store.checkpoint(task.id, claim.token!, checkpoint);
  await store.fail(task.id, claim.token!, "assessment-stalled");
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = (await storage.load())!;
  const row = (data.executions as any[])[0];
  row.parentContinuation = {requestId:"prior",executionHash:"a".repeat(64),fingerprint:"b".repeat(64),evidence:"previous",at:100};
  row.lastWorkerReportAt = freshReport ? 101 : 100;
  delete row.assessmentStalledEventId; data.events = [];
  await storage.save(data, true);
  const reload = new ExecutionStore(file); await reload.load();
  await reload.recover(new Map()); await reload.recover(new Map());
  assert.equal(reload.events().length, freshReport ? 1 : 0);
  assert.equal(reload.list()[0]!.checkpoint, checkpoint);
  assert.equal(reload.list()[0]!.status, "blocked");
  if (!freshReport) return;
  const eventId = reload.events()[0]!.id;
  const text = reload.assessmentStalledText(reload.list()[0]!);
  assert.match(text, /connector verified; reload outstanding/);
  await reload.ack(eventId); await reload.recover(new Map());
  assert.equal(reload.events().length, 0);
  assert.ok(reload.assessmentStalledAllowed({source:"host", sessionKey:"parent", id:"dispatch-event:" + eventId, text,
    hostEvent:{executionId:task.id,assessmentStalled:{eventId}}}));
});

test("startup restores a legacy acknowledged assessment question exactly once without replaying its effect", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "legacy-question-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "request", "authorized work", "sequential");
  const claim = await store.claim(task.id);
  await store.intent(task.id, claim.token!, "worker-effect", "unsafe");
  await store.checkpoint(task.id, claim.token!, JSON.stringify({ outcomes: [], assessment: { mainClarification: true, index: 0, reply: "Retained report" } }));
  await store.ask(task.id, claim.token!, "Which evidence is missing?", true);
  const event = store.events().find(e => e.type === "question")!;
  await store.ack(event.id);
  // Reproduce a pre-upgrade record: no retained event identity and no outbox event.
  // Re-save through the content-addressed store, preserving checksums.
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = await storage.load();
  const entry = (data!.executions as any[]).find(e => e.id === task.id); delete entry.question.eventId;
  await storage.save(data!, true);
  const fresh = new ExecutionStore(file); await fresh.load();
  await fresh.recover(new Map());
  const restored = fresh.events().filter(e => e.type === "question");
  assert.equal(restored.length, 1);
  assert.equal(fresh.list()[0]!.intent?.key, "worker-effect");
  assert.equal(fresh.list()[0]!.status, "paused");
  await fresh.recover(new Map());
  assert.equal(fresh.events().filter(e => e.type === "question").length, 1);
  await fresh.ack(restored[0]!.id); await fresh.recover(new Map());
  assert.equal(fresh.events().filter(e => e.type === "question").length, 0);
});

test("startup restores an acknowledged ordinary question without restarting the worker", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "legacy-ordinary-question-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "request", "authorized work", "direct");
  const claim = await store.claim(task.id); await store.ask(task.id, claim.token!, "Which target?");
  await store.ack(store.events().find(e => e.type === "question")!.id);
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = await storage.load(); delete (data!.executions as any[]).find(e => e.id === task.id).question.eventId;
  await storage.save(data!, true);
  const fresh = new ExecutionStore(file); await fresh.load(); await fresh.recover(new Map());
  assert.equal(fresh.events().filter(e => e.type === "question").length, 1);
  assert.equal(fresh.list()[0]!.status, "paused");
});

test("retained assessment question survives restart and answer never settles the effect intent", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "assessment-question-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json");
  const store = new ExecutionStore(file);
  await store.load();
  const task = await store.submit("parent", "request", "authorized work", "sequential");
  const running = await store.claim(task.id);
  await store.intent(task.id, running.token!, "worker-effect", "unsafe");
  await assert.rejects(store.ask(task.id, running.token!, "Clarify?"), /unresolved effect intent/);
  await assert.rejects(store.ask(task.id, running.token!, "Clarify?", true), /checkpoint required/);
  await store.checkpoint(task.id, running.token!, JSON.stringify({
    outcomes: [], assessment: { mainClarification: true, index: 0, reply: "Retained report" },
  }));
  await store.ask(task.id, running.token!, "Which evidence is missing?", true);
  const question = store.list()[0]!.question!;
  const fresh = new ExecutionStore(file);
  await fresh.load();
  assert.equal(fresh.list()[0]!.question?.retainedAssessment, true);
  await assert.rejects(fresh.answer("other-parent", task.id, question.id, "Override"), /awaiting/);
  await assert.rejects(fresh.answer("parent", task.id, "stale-id", "Override"), /awaiting/);
  await fresh.answer("parent", task.id, question.id, "Inspect existing evidence only");
  assert.equal(fresh.list()[0]!.intent?.key, "worker-effect");
  assert.equal(fresh.list()[0]!.intent?.replay, "unsafe");
  assert.equal(fresh.list()[0]!.settledEffect, undefined);
  await assert.rejects(fresh.answer("parent", task.id, question.id, "Again"), /awaiting/);
});


test("stalled answered assessment creates one durable task-bound notification without replay", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "stalled-notice-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "req", "original", "sequential");
  const first = await store.claim(task.id); await store.intent(task.id, first.token!, "effect", "unsafe");
  await store.checkpoint(task.id, first.token!, JSON.stringify({ outcomes: [], assessment: { index: 0, reply: "report", mainClarification: true } }));
  await store.ask(task.id, first.token!, "What remains?", true);
  await store.answer("parent", task.id, store.list()[0]!.question!.id, "Inspect receipt");
  const next = await store.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true });
  await store.fail(task.id, next.token!, "assessment-stalled");
  const notice = store.events().find(e => e.type === "assessment-stalled")!;
  assert.match(store.events().find(e => e.type === "status" && e.text.startsWith("Assessment stopped"))!.text, /prior results are retained/);
  assert.ok(notice); const held = store.list()[0]!;
  const input = { id: `dispatch-event:${notice.id}`, source: "host" as const, sessionKey: "parent", text: store.assessmentStalledText(held), hostEvent: { executionId: task.id, assessmentStalled: { eventId: notice.id } } };
  assert.equal(store.assessmentStalledAllowed(input), true);
  assert.equal(store.assessmentStalledAllowed({ ...input, sessionKey: "other" }), false);
  assert.equal(store.assessmentStalledAllowed({ ...input, text: input.text + " forged" }), false);
  await store.ack(notice.id);
  const fresh = new ExecutionStore(file); await fresh.load(); await fresh.recover(new Map());
  assert.equal(fresh.events().filter(e => e.type === "assessment-stalled").length, 0);
  assert.equal(fresh.assessmentStalledAllowed(input), true);
  assert.equal(fresh.list()[0]!.intent?.key, "effect");
  assert.equal(fresh.list()[0]!.recoveryGrant, undefined);
  await fresh.control(task.id, "pause");
  assert.equal(fresh.assessmentStalledAllowed(input), false);
});


test("a later answered assessment question produces its own stalled notice", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "stalled-new-question-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json")); await store.load();
  const task = await store.submit("parent", "req", "original", "sequential");
  const first = await store.claim(task.id); await store.intent(task.id, first.token!, "effect", "unsafe");
  const checkpoint = JSON.stringify({ outcomes: [], assessment: { index: 0, reply: "report", mainClarification: true } });
  await store.checkpoint(task.id, first.token!, checkpoint);
  await store.ask(task.id, first.token!, "First question", true);
  await store.answer("parent", task.id, store.list()[0]!.question!.id, "First answer");
  const second = await store.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true });
  await store.fail(task.id, second.token!, "assessment-stalled");
  const old = store.events().find(e => e.type === "assessment-stalled")!; await store.ack(old.id);
  // Simulate a legitimately reconciled claim, preserving the same effect intent.
  const storage = new PartitionedJson(store.file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = await storage.load(); const row = (data!.executions as any[]).find(e => e.id === task.id);
  row.status = "ready"; row.recoveryGrant = { action: "continue", restarts: row.restarts };
  await storage.save(data!, true);
  const fresh = new ExecutionStore(store.file); await fresh.load();
  const third = await fresh.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true });
  await fresh.checkpoint(task.id, third.token!, checkpoint);
  await fresh.ask(task.id, third.token!, "Second question", true);
  assert.equal(fresh.list()[0]!.assessmentStalledEventId, undefined);
  await fresh.answer("parent", task.id, fresh.list()[0]!.question!.id, "Second answer");
  const fourth = await fresh.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true });
  await fresh.fail(task.id, fourth.token!, "assessment-stalled");
  const notice = fresh.events().find(e => e.type === "assessment-stalled")!;
  assert.ok(notice); assert.notEqual(notice.id, old.id);
  assert.equal(fresh.list()[0]!.intent?.key, "effect");
});

test("startup repairs a stalled receipt from an older question episode once", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "stale-stalled-")); t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json"), store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "req", "original", "sequential");
  const first = await store.claim(task.id); await store.intent(task.id, first.token!, "effect", "unsafe");
  await store.checkpoint(task.id, first.token!, JSON.stringify({ outcomes: [], assessment: { index: 0, reply: "report", mainClarification: true } }));
  await store.ask(task.id, first.token!, "Current question", true); await store.answer("parent", task.id, store.list()[0]!.question!.id, "Current answer");
  const next = await store.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true });
  await store.fail(task.id, next.token!, "assessment-stalled");
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = await storage.load(); const row = (data!.executions as any[]).find(e => e.id === task.id);
  row.assessmentStalledEventId = "old-event"; row.assessmentStalledQuestionId = "old-question"; data!.events = [];
  await storage.save(data!, true);
  const fresh = new ExecutionStore(file); await fresh.load(); await fresh.recover(new Map()); await fresh.recover(new Map());
  const notices = fresh.events().filter(e => e.type === "assessment-stalled");
  assert.equal(notices.length, 1); assert.notEqual(notices[0]!.id, "old-event");
  assert.equal(fresh.list()[0]!.assessmentStalledQuestionId, fresh.list()[0]!.question!.id);
  assert.equal(fresh.list()[0]!.intent?.key, "effect");
});

test("startup preserves legacy unbound receipt rather than inventing a duplicate", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "legacy-receipt-")); t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json"), store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "req", "original", "sequential");
  const first = await store.claim(task.id); await store.intent(task.id, first.token!, "effect", "unsafe");
  await store.checkpoint(task.id, first.token!, JSON.stringify({ outcomes: [], assessment: { index: 0, reply: "report", mainClarification: true } }));
  await store.ask(task.id, first.token!, "Question", true); await store.answer("parent", task.id, store.list()[0]!.question!.id, "Answer");
  const next = await store.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true });
  await store.fail(task.id, next.token!, "assessment-stalled");
  const notice = store.events().find(e => e.type === "assessment-stalled")!; await store.ack(notice.id);
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = await storage.load(); delete (data!.executions as any[]).find(e => e.id === task.id).assessmentStalledQuestionId; await storage.save(data!, true);
  const fresh = new ExecutionStore(file); await fresh.load(); await fresh.recover(new Map());
  assert.equal(fresh.events().filter(e => e.type === "assessment-stalled").length, 0);
  assert.equal(fresh.list()[0]!.assessmentStalledEventId, notice.id);
});

test("startup reconstructs only eligible legacy exhausted assessment notice once", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "legacy-stalled-")); t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json"); const store = new ExecutionStore(file); await store.load();
  const task = await store.submit("parent", "req", "original", "sequential");
  const first = await store.claim(task.id); await store.intent(task.id, first.token!, "effect", "unsafe");
  await store.checkpoint(task.id, first.token!, JSON.stringify({ outcomes: [], assessment: { index: 0, reply: "report", mainClarification: true } }));
  await store.ask(task.id, first.token!, "What remains?", true); await store.answer("parent", task.id, store.list()[0]!.question!.id, "Inspect receipt");
  const next = await store.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true }); await store.fail(task.id, next.token!, "assessment-stalled");
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const data = await storage.load(); const row = (data!.executions as any[]).find(e => e.id === task.id);
  row.diagnosticCode = "retry-exhausted"; delete row.assessmentStalledEventId;
  data!.events = (data!.events as any[]).filter(e => e.type !== "assessment-stalled"); await storage.save(data!, true);
  const fresh = new ExecutionStore(file); await fresh.load(); await fresh.recover(new Map()); await fresh.recover(new Map());
  assert.equal(fresh.events().filter(e => e.type === "assessment-stalled").length, 1);
  assert.equal(fresh.list()[0]!.diagnosticCode, "retry-exhausted"); assert.equal(fresh.list()[0]!.intent?.key, "effect");
});

test("an admitted stalled-assessment turn keeps its authority after its own decision wakes the execution", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "stalled-active-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json")); await store.load();
  const task = await store.submit("parent", "req", "original", "sequential");
  const first = await store.claim(task.id); await store.intent(task.id, first.token!, "effect", "unsafe");
  await store.checkpoint(task.id, first.token!, JSON.stringify({ outcomes: [], assessment: { index: 0, reply: "report", mainClarification: true } }));
  await store.ask(task.id, first.token!, "What remains?", true);
  await store.answer("parent", task.id, store.list()[0]!.question!.id, "Inspect receipt");
  const next = await store.claim(task.id, { strategy: "sequential", version: 1, replaySafe: false, reconcile: true });
  await store.fail(task.id, next.token!, "assessment-stalled");
  const notice = store.events().find(e => e.type === "assessment-stalled")!;
  const input = { id: `dispatch-event:${notice.id}`, source: "host" as const, sessionKey: "parent", text: store.assessmentStalledText(store.list()[0]!), hostEvent: { executionId: task.id, assessmentStalled: { eventId: notice.id } } };
  assert.equal(store.assessmentStalledAllowed(input), true);
  // The turn's own steering decision legitimately wakes the held execution.
  await store.recordDecision("parent", task.id, "own-step", "Concrete independent next step", () => true);
  assert.equal(store.list()[0]!.status, "ready");
  assert.equal(store.assessmentStalledAllowed(input), false, "a queued or replayed notice must not be admitted from a woken execution");
  assert.equal(store.assessmentStalledAllowed(input, true), true, "the already admitted active turn keeps its authority");
  assert.equal(store.assessmentStalledAllowed({ ...input, sessionKey: "other" }, true), false);
  assert.equal(store.assessmentStalledAllowed({ ...input, text: input.text + " forged" }, true), false);
  await store.control(task.id, "pause");
  await store.control(task.id, "cancel").catch(() => undefined);
  assert.equal(store.assessmentStalledAllowed(input, true), false, "pause/cancel still revoke the active turn");
});
