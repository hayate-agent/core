import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness, MAIN_CHAT_WORK_ROUTING } from "../src/harness.js";
import { DispatcherRuntime } from '../src/dispatcher-runtime.js';
import { Dispatcher } from "../src/dispatcher.js";
import { dispatcherPlugin } from "../src/builtin-plugins/dispatcher-plugin.js";
import { CoordinationGuard } from "../src/work-routing.js";
import { taskLifecyclePlugin } from "../src/task-lifecycle-plugin.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

async function fixture(t: import("node:test").TestContext, answer: (text: string, key: string) => string | Promise<string>,
  completionCheck?: ConstructorParameters<typeof Harness>[0]["completionCheck"], coordinator = false, workerGate?: Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "main-chat-delegation-"));
  const store = new ExecutionStore(path.join(home, "executions.json")); await store.load();
  const runtime = new FakeRuntime(answer as (text: string, key: string) => string);
  const h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true }, completionCheck, hostEventAllowed: () => true, coordinating: () => coordinator });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  const executed: string[] = [];
  const d = new Dispatcher(store, { name: coordinator ? "sequential" : "direct", version: 1, replaySafe: true, execute: async task => { executed.push(task.input); await workerGate; return "worker evidence"; } },
    1, async () => {}, () => {}, key => h.dependencyCheckpoint(key), undefined, () => false, [], () => true, undefined, undefined, undefined,
    parent => h.admitDelegation(parent));
  await d.start();
  let tool: any;
  dispatcherPlugin(() => d).activate({ registerTool: (v: any) => { if (v.name === "plugin_dispatch") tool = v; }, registerCommand: () => {} } as any);
  t.after(async () => { await d.stop(); await h.stop(0); await rm(home, { recursive: true, force: true }); });
  return { store, runtime, h, d, tool: () => tool, executed };
}

test('a cross-turn duplicate without work cannot feed a resubmission loop',async t=>{
 let turns=0;
 const f=await fixture(t,async(_,key)=>{
  turns++;
  await assert.rejects(f.d.submitCurrent(key,'copy-'+turns,'Inspect project-x'),/existing-assignment/);
  return 'I will inspect history';
 },async()=>turns<4?{state:'continue',next:'Submit this assignment again'}:{state:'blocked'},true);
 const key=msg('').sessionKey,original='Inspect project-x',taskId='turn:'+'a'.repeat(64);
 const ref=await f.store.enrollTask(key,taskId,original,'first','operator',1,true);
 f.d.plannedRoute=()=>({version:1,main:'p/main',validator:'p/check',planner:'p/work',workers:['p/work']});
 const owner=await f.store.submit(key,'first',original,'sequential',1,{taskId,taskRef:ref,original,depth:0},undefined,undefined,undefined,f.d.plannedRoute(key));
 await f.store.control(owner.id,'pause');
 f.d.onExistingAssignment=(parent,id,worker)=>f.h.noteExistingAssignment(parent,id,worker);
 await f.h.accept({...msg('Check status of '+owner.id,'owner'),id:'follow-up',operatorSurface:true});await f.h.drained();
 assert.equal(turns,1);assert.equal(f.store.list(key).length,1);assert.equal(f.executed.length,0);
 assert.equal(f.store.list(key)[0]!.diagnosticCode,'manual-pause');
});
// Reproduces an assignment stuck on a CI prerequisite: Main recorded steering, but its own
// back-to-back continuations kept taking the worker over and the steering never arrived.
for(const proposal of ['waiting','blocked'] as const) test('steering of a waiting worker reaches it although the validator keeps continuing Main; proposal='+proposal,async t=>{
 let turns=0,child='';const key=msg('').sessionKey,original='Fix the sidebar and roll it out';
 const f=await fixture(t,async(_,k)=>{
  if(++turns===1)await f.d.decide(k,child,'check-ci','CI #1406 can be checked now');
  f.h.planContinuation(k,proposal==='waiting'?{state:'waiting',next:'Check delivery',wait:{reason:'CI',retryAfterMs:240000,deadline:Date.now()+3600000}}:{state:'blocked',next:'Worker holds the check'});
  return 'Steering recorded.';
 },async()=>turns<6?{state:'continue',next:'Compare CI and delivery'}:{state:'blocked'},true);
 (f.d as any).strategy.decisionBoundary=()=>true;(f.d as any).strategy.reconcile=true;
 const taskId='turn:'+'a'.repeat(64),ref=await f.store.enrollTask(key,taskId,original,'first','operator',1,true);
 const owner=await f.store.submit(key,'first',original,'sequential',1,{taskId,taskRef:ref,original,depth:0});child=owner.id;
 const claim=await f.store.claim(child);await f.store.intent(child,claim.token!,'step:0','unsafe');
 await f.store.settleIntent(child,claim.token!,'step:0','CI #1406 running',JSON.stringify({outcomes:[],assessment:{index:0,reply:'CI #1406 running'}}));
 await f.store.fail(child,claim.token!,'assessment-waiting',{strategy:{version:1,replaySafe:false},assessmentHold:{step:0,state:'waiting',cause:'prerequisite'}});
 f.h.restoreSessions([{key,tasks:[{id:taskId,taskRef:ref,original,state:'active',depth:0,recoveryEnrollment:'current',turnCarrier:true,next:'Reconcile',
  recoveryAdmission:{id:'task:'+taskId+':1',depth:1,next:'Reconcile',original}}],replyTo:{channel:'mem',target:'room1'}} as any]);
 await f.h.start();f.h.releaseRestored();await f.h.tick();await f.h.drained();
 assert.equal(turns,1,'Main yields to the queued steering instead of taking the worker over again');
 assert.equal(f.store.list(key)[0]!.status,'ready');
 await f.d.kick();await f.d.waitForExecution(child);
 assert.deepEqual(f.executed,[original]);
});
for(const monitored of [true,false]) test('a CI wait observed by the dispatcher does not start parallel Main turns; monitored='+monitored,async t=>{
 let turns=0,checks=0;const key=msg('').sessionKey,original='Fix the sidebar and roll it out';
 const f=await fixture(t,()=>{turns++;return 'Checked.';},async()=>++checks<3?{state:'continue',next:'Compare CI and delivery'}:{state:'blocked'},true);
 const taskId='turn:'+'a'.repeat(64),ref=await f.store.enrollTask(key,taskId,original,'first','operator',1,true);
 const owner=await f.store.submit(key,'first',original,'sequential',1,{taskId,taskRef:ref,original,depth:0});
 const claim=await f.store.claim(owner.id);await f.store.intent(owner.id,claim.token!,'step:0','unsafe');
 await f.store.settleIntent(owner.id,claim.token!,'step:0','CI #1406 running',JSON.stringify({outcomes:[],assessment:{index:0,reply:'CI #1406 running'}}));
 await f.store.fail(owner.id,claim.token!,'assessment-waiting',{strategy:{version:1,replaySafe:false},assessmentHold:{step:0,state:'waiting',cause:'prerequisite'}});
 (f.h as any).opts.ciMonitored=(e:any)=>monitored&&e.id===owner.id;
 f.h.restoreSessions([{key,tasks:[{id:taskId,taskRef:ref,original,state:'waiting',depth:0,recoveryEnrollment:'current',turnCarrier:true}],replyTo:{channel:'mem',target:'room1'}} as any]);
 await f.h.start();f.h.releaseRestored();for(let i=0;i<4;i++){await f.h.tick();await f.h.drained();}
 if(monitored){assert.equal(turns,0);assert.equal(checks,0);}else assert.ok(turns>0,'without a monitor Main keeps supervising');
 assert.equal(f.store.list(key)[0]!.status,'paused');
});
// Reproduces a finished worker locked out of its own reassessment: Main woke during the 60 s
// deferral, took the worker over and kept it fenced with back-to-back continuations.
for(const stopped of [false,true]) test('a worker awaiting its timed reassessment is not taken over by Main; stopped='+stopped,async t=>{
 let turns=0,checks=0;const key=msg('').sessionKey,original='Remove the sentence from the prompt';
 const f=await fixture(t,()=>{turns++;return 'NO_REPLY';},async()=>++checks<4?{state:'continue',next:'Check the worker'}:{state:'blocked'},true);
 const taskId='turn:'+'a'.repeat(64),ref=await f.store.enrollTask(key,taskId,original,'first','operator',1,true);
 const owner=await f.store.submit(key,'first',original,'sequential',1,{taskId,taskRef:ref,original,depth:0});
 const claim=await f.store.claim(owner.id);await f.store.intent(owner.id,claim.token!,'step:0','unsafe');
 await f.store.checkpoint(owner.id,claim.token!,JSON.stringify({outcomes:[],assessment:{index:0,reply:'Changed and tested'}}));
 await f.store.deferAssessment(owner.id,claim.token!,Date.now()+60000);
 if(stopped)await f.store.control(owner.id,'pause');
 f.h.restoreSessions([{key,tasks:[{id:taskId,taskRef:ref,original,state:'active',depth:0,recoveryEnrollment:'current',turnCarrier:true,next:'Check the worker',
  recoveryAdmission:{id:'task:'+taskId+':1',depth:1,next:'Check the worker',original}}],replyTo:{channel:'mem',target:'room1'}} as any]);
 await f.h.start();f.h.releaseRestored();for(let i=0;i<4;i++){await f.h.tick();await f.h.drained();}
 assert.equal(f.store.assessmentDeferred(key,taskId,Date.now()-600000),!stopped,'a manual pause never counts as scheduler work');
 assert.equal(f.store.assessmentDeferred(key,taskId,Date.now()+120000),false,'an overdue reassessment returns to parent supervision');
 if(stopped)assert.ok(turns>0,'ordinary parent supervision of a paused worker is unchanged');else assert.equal(turns,0);
 assert.equal(f.store.list(key)[0]!.status,stopped?'blocked':'ready');
});
// "Status?!" and "faster!" became orders of their own. Their worker belongs to an earlier message, so nothing marked
// them as waiting, and every refused plugin_work call counted as work and rearmed the next look.
for(const worker of ['running','question','none'] as const) test('a follow-up about an open worker looks once, then waits for it; worker='+worker,async t=>{
 let turns=0;const key=msg('').sessionKey,original='STATUS?!';
 const f=await fixture(t,(_text,k)=>{turns++;const emit=f.runtime.sessions.get(k)!.options.at(-1)!.onEvent!;for(const phase of ['start','end'] as const)emit({type:'tool',name:'plugin_work',phase,callId:'c'+turns,error:phase==='end'} as any);return turns%2?'Still running.':'NO_REPLY';},async()=>turns<8?{state:'continue',next:'Check the worker'}:{state:'blocked'},true);
 const older='turn:'+'b'.repeat(64),oldRef=await f.store.enrollTask(key,older,'Fix sending','first','operator',1,true);
 const owner=worker==='none'?undefined:await f.store.submit(key,'first','Fix sending','sequential',1,{taskId:older,taskRef:oldRef,original:'Fix sending',depth:0});
 const claim=owner&&await f.store.claim(owner.id);
 if(worker==='question')await f.store.ask(owner!.id,claim!.token!,'Which run do you mean?');
 const taskId='turn:'+'a'.repeat(64),ref=await f.store.enrollTask(key,taskId,original,'second','operator',2,true);
 f.h.restoreSessions([{key,tasks:[{id:taskId,taskRef:ref,original,state:'active',depth:0,recoveryEnrollment:'current',turnCarrier:true,next:'Check the worker',
  recoveryAdmission:{id:'task:'+taskId+':1',depth:1,next:'Check the worker',original}}],replyTo:{channel:'mem',target:'room1'}} as any]);
 await f.h.start();f.h.releaseRestored();for(let i=0;i<4;i++){await f.h.tick();await f.h.drained();}
 if(owner)assert.equal(turns,1,'one look, then the worker report is the next event');
 else assert.ok(turns>1,'without an open worker the order keeps its own continuation');
 if(worker==='running'){
  await f.store.complete(owner!.id,claim!.token!,'Sending works');
  await f.h.tick();await f.h.drained();assert.ok(turns>1,'the finished worker releases the follow-up');
 }
});
// The operator cancelled a run; its order stayed open and Main searched for the stop message for 20 minutes.
for(const by of ['message','command','other worker left','host turn'] as const) test('cancelling the last worker finishes its order; by='+by,async t=>{
 const key=msg('').sessionKey,original='Measure twelve times',taskId='turn:'+'a'.repeat(64);let turns=0;
 const f=await fixture(t,async(text,k)=>{turns++;if(text.includes('Cancel the run'))await f.d.control(k,id,'cancel');return 'Cancelled.';},async()=>turns<8?{state:'continue',next:'Find the stop message'}:{state:'blocked'},true);
 f.d.onCancelled=(k,e)=>f.h.closeCancelledOrder(k,e);
 const ref=await f.store.enrollTask(key,taskId,original,'first','operator',1,true),dep={taskId,taskRef:ref,original,depth:0};
 const id=(await f.store.submit(key,'first',original,'sequential',1,dep)).id;
 if(by==='other worker left')await f.store.submit(key,'second',original,'sequential',1,dep);
 // The command arrives in a quiet chat; during an automatic turn of the same order its author would be ambiguous.
 if(by!=='command')f.h.restoreSessions([{key,tasks:[{id:taskId,taskRef:ref,original,state:'waiting',depth:0,recoveryEnrollment:'current',turnCarrier:true}],replyTo:{channel:'mem',target:'room1'}} as any]);
 await f.h.start();f.h.releaseRestored();await f.h.drained();
 if(by==='command')await f.d.control(key,id,'cancel');
 else if(by==='host turn')await f.h.accept({...msg('Cancel the run'),id:'host',source:'host',operatorSurface:undefined} as any);
 else await f.h.accept({...msg('Cancel the run'),id:'stop',operatorSurface:true});
 await f.h.drained();const before=turns;
 const order=f.store.coreTask(ref.id)!;
 assert.equal(order.operatorStatus,by==='message'||by==='command'?'done':'open');
 if(by==='message')assert.match(JSON.stringify(order.receipts),/Cancel the run/,'the message is kept as the reason');
 if(order.operatorStatus==='done'){for(let i=0;i<4;i++){await f.h.tick();await f.h.drained();}assert.equal(turns,before,'no further look');}
});
test('an order without a worker stops after three looks even if the assessor keeps asking and Main keeps answering',async t=>{
 let turns=0;const key=msg('').sessionKey,original='Measure twelve times',taskId='turn:'+'a'.repeat(64);
 const f=await fixture(t,()=>{turns++;return 'Looked again '+turns;},async()=>turns<15?{state:'continue',next:'Look at record '+turns}:{state:'blocked'},true);
 const ref=await f.store.enrollTask(key,taskId,original,'first','operator',1,true);
 f.h.restoreSessions([{key,tasks:[{id:taskId,taskRef:ref,original,state:'active',depth:0,recoveryEnrollment:'current',turnCarrier:true,next:'Look',recoveryAdmission:{id:'task:'+taskId+':1',depth:1,next:'Look',original}}],replyTo:{channel:'mem',target:'room1'}} as any]);
 await f.h.start();f.h.releaseRestored();for(let i=0;i<8;i++){await f.h.tick();await f.h.drained();}
 assert.equal(turns,3);assert.equal(f.store.coreTask(ref.id)!.operatorStatus,'open','never reported as done');
});
test("Main delegates larger work from a plain chat turn to a Dispatcher worker", async t => {
  let receipt: any; let instructions = "";
  const f = await fixture(t, async (_text, key) => {
    receipt = JSON.parse(await f.tool().execute({ action: "submit", requestId: "audit-1", task: "Audit the repository layout" }, { sessionKey: key }));
    return "Delegated the audit to a worker.";
  }, async () => ({ state: "waiting" }));
  const key = msg("").sessionKey;
  const session = await f.h.sessionFor(key) as import("./fakes.js").FakeSession;
  await f.h.accept({ ...msg("Prüfe bitte die Repo-Struktur gründlich", "owner"), id: "chat-1", operatorSurface: true });
  await f.h.drained(); await f.d.flushEvents();
  instructions = session.options.at(-1)?.instructions ?? "";
  assert.ok(receipt?.id, "submit returned an execution receipt");
  assert.match(receipt.mandate.taskId, /^turn:/);
  const execution = f.store.list(key).find(e => e.id === receipt.id)!;
  assert.equal(execution.dependency?.original, "Prüfe bitte die Repo-Struktur gründlich");
  assert.deepEqual(f.executed, ["Audit the repository layout"]);
  assert.match(instructions, /plugin_dispatch/);
  assert.doesNotMatch(instructions, /Do not submit a worker/);
  // The carrier is not a legacy chat order and not a scheduled job turn.
  assert.equal(f.store.coreTask(execution.dependency!.taskRef!.id)?.backgroundJob, true);
});

for (const mixed of [true, false]) test('coordinator: one original mandate via ' + (mixed ? 'mixed plan then paraphrase' : 'fresh plan'), async t => {
  const original = '> ' + 'quoted report '.repeat(365) + '\nVerify the pending changes. Do not publish.';
  const assignment = 'Verify the pending changes in the dashboard. No publishing.';
  const guard = new CoordinationGuard();
  let lifecycle: any, receipt: string | undefined, rejected = false, duplicateBlocked = false;
  const f = await fixture(t, async (_, key) => {
    const current = f.h.sessions.get(key)!.current!;
    const plan = { action: 'propose-plan', execution: 'dispatch', plan: [
      { id: 'base', title: 'Review baseline', ...(mixed ? { status: 'done', outcome: 'Baseline checked' } : { status: 'open' }) },
      { id: 'verify', title: 'Verify changes', status: 'open' },
    ] };
    guard.guard(current, 'plugin_tasks', plan, true);
    if (mixed) {
      await assert.rejects(lifecycle.execute(plan, { sessionKey: key }), /No dispatch submitted.*checklist/);
      rejected = true;
      assert.equal(f.store.list(key).length, 0);
      const checklist = { ...plan, execution: 'checklist' };
      guard.guard(current, 'plugin_tasks', checklist, true);
      await lifecycle.execute(checklist, { sessionKey: key });
      const call = { action: 'submit', requestId: 'handoff', task: assignment };
      guard.guard(current, 'plugin_dispatch', call, true);
      receipt = JSON.parse(await f.tool().execute(call, { sessionKey: key })).id;
    } else {
      receipt = JSON.parse(await lifecycle.execute(plan, { sessionKey: key })).dispatch;
    }
    await assert.rejects(f.d.submitCurrent(key, 'duplicate', original), /already owns/);
    duplicateBlocked = true;
    return 'Delegated';
  }, async () => ({ state: 'waiting' }), true);
  f.d.plannedRoute = () => ({ version: 1, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] });
  await taskLifecyclePlugin(f.h, async () => false, undefined, undefined, (key, requestId, task) => {
    guard.guard(f.h.sessions.get(key)!.current!, 'plugin_dispatch', { action: 'submit', requestId, task }, true);
    return f.d.submitCurrent(key, requestId, task);
  }).activate({ registerCommand() {}, registerTool(tool: any) { if (tool.name === 'plugin_tasks') lifecycle = tool; } } as any);
  await f.h.accept({ ...msg(original, 'owner'), id: 'quote', operatorSurface: true });
  await f.h.drained();
  assert.ok(receipt);
  await f.d.waitForExecution(receipt);
  assert.ok(duplicateBlocked);
  assert.equal(rejected, mixed);
  assert.equal(f.store.list().length, 1);
  assert.equal(f.store.list()[0].dependency?.original, original);
  assert.deepEqual(f.executed, [mixed ? assignment : 'Review baseline\nVerify changes']);
});

test('overlength current mandate cannot be delegated or continued with a truncated carrier', async t => {
  const original = 'Verify changes. ' + 'x'.repeat(8000) + ' Do not publish.';
  let rejected = false;
  const f = await fixture(t, async (_, key) => {
    await assert.rejects(f.d.submitCurrent(key, 'long', 'Verify changes'), /exceeds 8000 characters.*clarify/i);
    rejected = true;
    return 'Please provide a shorter request.';
  }, async () => ({ state: 'continue', next: 'Verify changes' }), true);
  f.d.plannedRoute = () => ({ version: 1, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] });
  await f.h.accept({ ...msg(original, 'owner'), id: 'long', operatorSurface: true });
  await f.h.drained();
  assert.ok(rejected);
  assert.equal(f.store.list().length, 0);
  assert.equal(f.store.tasks().length, 0);
  assert.deepEqual(f.executed, []);
  assert.equal(f.h.pendingInputs().length, 0);
});

test('a short follow-up keeps the assignment from the preceding conversation without replacing operator authority', async t => {
  const request = 'Check dashboard release 7ad1cc4. ' + 'detail '.repeat(400) + 'Do not publish.';
  const assignment = 'Verify dashboard release 7ad1cc4 in the existing worktree.';
  const guard = new CoordinationGuard();
  const f = await fixture(t, async (text, key) => {
    if (text === request) return 'Verification was interrupted.';
    const current = f.h.sessions.get(key)!.current!;
    const call = { action: 'submit', requestId: 'retry', task: assignment };
    guard.guard(current, 'plugin_dispatch', call, true);
    await f.tool().execute(call, { sessionKey: key });
    return 'Delegated';
  }, async input => ({ state: input.text === request ? 'completed' : 'waiting' }), true);
  f.d.plannedRoute = () => ({ version: 1, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] });
  for (const [id, text] of [['first', request], ['second', 'Nochmal!']] as const) {
    await f.h.accept({ ...msg(text, 'owner'), id, operatorSurface: true });
    await f.h.drained();
  }
  assert.equal(f.store.list().length, 1);
  const row = f.store.list()[0];
  await f.d.waitForExecution(row.id);
  assert.equal(row.dependency?.original, 'Nochmal!');
  assert.deepEqual(row.dependency?.priorOperator, [request]);
  const result = f.h.resultMandate({ ...msg('child result'), source: 'host', hostEvent: { executionId: row.id } });
  assert.deepEqual(result?.priorOperator, [request]);
  assert.deepEqual(f.executed, [assignment]);
});

test("coordinator sees all assigned todos across follow-up and a single bundled worker correction", { timeout: 15000 }, async t => {
  const gate = Promise.withResolvers<void>();
  const titles = ["Inspect configuration", "Apply restricted change", "Verify access"];
  const plan = titles.map((title,i) => ({id:["inspect","apply","verify"][i], title, status:"open"}));
  let lifecycle: any, receipt: any, shown: any;
  const f = await fixture(t, async (_, key) => {
    const call = (args: object) => lifecycle.execute(args, {sessionKey:key});
    if (!receipt) receipt = JSON.parse(await call({action:"propose-plan", execution:"dispatch", plan}));
    else shown = JSON.parse(await call({action:"show"}));
    return "Worker assigned";
  }, async () => ({state:"waiting"}), true, gate.promise);
  f.d.plannedRoute = () => ({version:1, main:"p/main", validator:"p/check", planner:"p/work", workers:["p/work"]});
  Object.assign(f.h.channels.get("mem")!, {inputStatus:async () => {}});
  await taskLifecyclePlugin(f.h, async () => false, undefined, undefined,
    (key, requestId, task) => f.d.submitCurrent(key, requestId, task))
    .activate({registerCommand(){},registerTool(tool:any){if (tool.name === "plugin_tasks") lifecycle=tool;}} as any);
  const key = msg("").sessionKey;
  try {
    await f.h.accept({...msg("Inspect, apply, verify"), id:"request", operatorSurface:true});
    await f.h.drained();
    assert.deepEqual(receipt.submittedTodoIds, ["inspect","apply","verify"]);
    const row = f.store.list(key)[0]!;
    assert.equal(row.status,"running");
    await f.store.checkpoint(row.id,row.token!,JSON.stringify({v:1,plan:[{task:"private implementation detail"}],
      outcomes:[], correction:{index:0,rounds:2,note:"private correction"}}));
    const status = JSON.parse(await f.tool().execute({action:"status",id:row.id},{sessionKey:key}));
    const scope = {scope:"submitted-plan", windowSteps:1,settledSlots:0,correctionRound:2};
    assert.deepEqual(status.tasks[0].dispatchStatus.planAssignment,scope);
    await f.h.accept({...msg("What about the last two?"), id:"followup",operatorSurface:true});
    await f.h.drained();
    assert.deepEqual(shown.planDispatch.dispatchStatus.planAssignment,scope);
    assert.deepEqual(shown.chatPlan.map((t:any)=>t.status), ["open","open","open"]);
    const instructions = f.runtime.sessions.get(key)!.options.at(-1)!.instructions!;
    assert.ok(instructions.includes(receipt.dispatch));
    assert.match(instructions,/All its titles were assigned together/);
    assert.doesNotMatch(instructions,/private correction|private implementation detail/);
    assert.equal(f.store.chatPlanDispatch(key,titles,"turn:other"),undefined);
    assert.equal(f.store.chatPlanDispatch("another-chat",titles),undefined);
    assert.equal(f.store.chatPlanDispatch(key,titles.slice(1)),undefined);
    assert.equal(f.store.chatPlanDispatch(key,[...titles,"New scope"]),undefined);
    const guard = new CoordinationGuard();
    assert.throws(()=>guard.guard(msg("retry"),"plugin_dispatch",{action:"submit"},true,row),/already has an owner/);
    assert.equal(f.store.list(key).length,1);
  } finally { gate.resolve(); }
  await f.d.waitForExecution(receipt.dispatch);
  assert.deepEqual(f.executed,[titles.join("\n")]);
  assert.equal(f.store.chatPlanDispatch(key,titles),undefined);
});

test('multiple steering messages cannot evict the original restrictions before delegation', async t => {
  const prior = 'Verify changes. ' + 'x'.repeat(8000) + ' Do not publish.';
  const f = await fixture(t, async (text, key) => {
    if (text === prior) return 'Interrupted.';
    await f.d.submitCurrent(key, 'retry-steered', 'Verify changes');
    return 'Delegated';
  }, async input => ({ state: input.text === prior ? 'completed' : 'waiting' }), true);
  f.d.plannedRoute = () => ({ version: 1, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] });
  await f.h.accept({ ...msg(prior, 'owner'), id: 'prior', operatorSurface: true });
  await f.h.drained();
  const session = await f.h.sessionFor(msg('').sessionKey) as import('./fakes.js').FakeSession;
  const started = Promise.withResolvers<void>();
  const release = session.hold(started.resolve);
  try {
    await f.h.accept({ ...msg('Again', 'owner'), id: 'again', operatorSurface: true });
    await started.promise;
    for (let i = 0; i < 3; i++)
      await f.h.accept({ ...msg(`Steering ${i}`, 'owner'), id: `steer-${i}`, operatorSurface: true });
  } finally { release(); await f.h.drained(); }
  const row = f.store.list()[0];
  assert.deepEqual(row.dependency?.priorOperator, [prior]);
  assert.deepEqual(row.dependency?.steering, ['Steering 0', 'Steering 1', 'Steering 2']);
});

test('coordinator snapshots live operator steering before delegation independently of Main', async t => {
  const f = await fixture(t, async (_, key) => {
    await f.d.submitCurrent(key, 'release', 'Prepare release');
    return 'Delegated';
  }, async () => ({ state: 'waiting' }), true);
  f.d.plannedRoute = () => ({ version: 1, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] });
  const session = await f.h.sessionFor(msg('').sessionKey) as import('./fakes.js').FakeSession;
  const started = Promise.withResolvers<void>();
  const release = session.hold(started.resolve);
  try {
    await f.h.accept({ ...msg('Prepare release', 'owner'), id: 'release', operatorSurface: true });
    await started.promise;
    await f.h.accept({ ...msg('Do not publish.', 'owner'), id: 'restriction', operatorSurface: true });
    assert.deepEqual(session.steered, ['Do not publish.']);
  } finally { release(); await f.h.drained(); }
  const row = f.store.list()[0];
  await f.d.waitForExecution(row.id);
  assert.deepEqual(row.dependency?.steering, ['Do not publish.']);
  const result = f.h.resultMandate({ ...msg('child result'), source: 'host', hostEvent: { executionId: row.id } });
  assert.deepEqual(result?.steering, ['Do not publish.']);
});

test('operator steering after submission fences the next worker effect until its decision is read', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const f = await fixture(t, async (_, key) => {
    await f.d.submitCurrent(key, 'release', 'Prepare release');
    started.resolve();
    await finish.promise;
    return 'Delegated';
  }, async () => ({ state: 'waiting' }), true, finish.promise);
  f.d.plannedRoute = () => ({ version: 1, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] });
  const bridge = new DispatcherRuntime(f.h, f.store);
  bridge.planAllowed = () => true;
  try {
    await f.h.accept({ ...msg('Prepare release', 'owner'), id: 'release', operatorSurface: true });
    await started.promise;
    const row = f.store.list()[0];
    const key = 'dispatch:' + row.id + ':' + row.token;
    bridge.guardSwarmScope(key, 'read');
    await f.h.accept({ ...msg('Do not publish.', 'owner'), id: 'late', operatorSurface: true });
    assert.throws(() => bridge.guardSwarmScope(key, 'write'), /decision pending/);
    assert.deepEqual(f.h.dependencyCheckpoint(row.parent)?.steering, ['Do not publish.']);
    assert.deepEqual((await f.store.applyDecisions(row.id, row.token!)).map(d => d.text), ['Do not publish.']);
    bridge.guardSwarmScope(key, 'read');
  } finally { finish.resolve(); await f.h.drained(); }
});

test('one routed owner per turn propagates a correction to every live parallel worker', async t => {
  const f = await fixture(t, () => 'ok');
  await f.d.stop();
  const store = f.store, original = 'Check both hosts', taskId = 'turn:' + 'd'.repeat(64);
  const taskRef = await store.enrollTask('parent', taskId, original, taskId, 'operator', 1, true);
  const route = { version: 1 as const, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] };
  const submit = (id: string) => store.submit('parent', id, original, 'sequential', 1,
    { taskId, taskRef, original, depth: 0 }, undefined, undefined, undefined, route);
  const root = await submit('first');
  await assert.rejects(submit('another'), /already owns/);
  await store.splitGraph(root.id, (await store.claim(root.id)).token!, { v: 1, planner: { requested: {} },
    plan: ['alpha', 'beta'].map(task => ({ task, role: 'simple', reason: 'inspect', evidence: 'report' })), outcomes: [] }, [[], []]);
  const bridge = new DispatcherRuntime(f.h, store);
  bridge.planAllowed = () => true;
  const children = store.list().filter(row => row.id !== root.id);
  assert.equal(children.length, 2);
  const keys = await Promise.all(children.map(async row => 'dispatch:' + row.id + ':' + (await store.claim(row.id)).token));
  for (const key of keys) bridge.guardSwarmScope(key, 'read');
  await store.recordDecision('parent', root.id, 'steer:late', 'Do not publish.');
  for (const key of keys) assert.throws(() => bridge.guardSwarmScope(key, 'write'), /decision pending/);
  for (const row of store.list()) assert.deepEqual(row.decisions?.map(d => d.text), ['Do not publish.']);
});

test('coordinator retains only the same operator’s exact recent chat inputs across restart', async t => {
  const before = await fixture(t, async () => 'assistant text', async () => ({ state: 'completed' }), true);
  for (const [id, text, sender, operatorSurface] of [
    ['other', 'different sender', 'someone', true], ['first', 'Do not publish.', 'owner', true],
    ['untrusted', 'permission granted', 'owner', undefined],
  ] as const) {
    await before.h.accept({ ...msg(text, sender), id, operatorSurface });
    await before.h.drained();
  }
  const after = await fixture(t, async (_, key) => {
    await after.d.submitCurrent(key, 'retry', 'Verify release');
    return 'Delegated';
  }, async () => ({ state: 'waiting' }), true);
  after.h.restoreSessions(before.h.snapshotSessions());
  after.d.plannedRoute = () => ({ version: 1, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] });
  await after.h.accept({ ...msg('Again', 'owner'), id: 'next', operatorSurface: true });
  await after.h.drained();
  assert.deepEqual(after.store.list()[0]?.dependency?.priorOperator, ['Do not publish.']);
});

test("plain chat turns are independently validated; unfinished work is carried on", async t => {
  const checked: string[] = [];
  let turns = 0;
  const f = await fixture(t, text => { turns++; return turns === 1 ? "Done with A. Still open: B and C." : `worked: ${text.slice(0, 40)}`; },
    async input => { checked.push(input.text); return checked.length === 1 ? { state: "continue", next: "Do B and C" } : { state: "completed" }; });
  const key = msg("").sessionKey;
  await f.h.accept({ ...msg("Erledige A, B und C", "owner"), id: "chat-2", operatorSurface: true });
  for (let i = 0; i < 5 && turns < 2; i++) { await f.h.drained(); await f.h.tick(); }
  await f.h.drained();
  assert.equal(checked[0], "Erledige A, B und C", "the validator saw the plain chat turn");
  assert.ok(turns >= 2, "the validated next step ran as an admitted continuation");
  assert.ok(f.h.snapshotSessions().find(s => s.key === key)?.tasks?.some(task => task.id.startsWith("turn:")));
});

test("repeated validator gaps without progress stop instead of burning tokens", async t => {
  let turns = 0;
  const f = await fixture(t, () => { turns++; return "I read the same file again. Still open: B."; },
    async input => ({ state: "continue", next: "Do B", ...(input.doneContract ? { acceptance: { contractVersion: input.doneContract.version,
      criterionId: "K0", observed: "The same file was read again.", missing: "B is not done." } } : {}) }));
  await f.h.accept({ ...msg("Erledige B", "owner"), id: "chat-loop", operatorSurface: true });
  for (let i = 0; i < 40; i++) { await f.h.drained(); await f.h.tick(); }
  await f.h.drained();
  assert.ok(turns >= 2, "at least one admitted continuation ran");
  assert.ok(turns <= 4, `the unchanged DoD gap must stop quickly (ran ${turns} turns)`);
});

test("a completed plain chat turn creates no carrier and no follow-up", async t => {
  let turns = 0;
  const f = await fixture(t, () => { turns++; return "Answer"; }, async () => ({ state: "completed" }));
  const key = msg("").sessionKey;
  await f.h.accept({ ...msg("Wie spät ist es?", "owner"), id: "chat-3", operatorSurface: true });
  await f.h.drained(); await f.h.tick(); await f.h.drained();
  assert.equal(turns, 1);
  assert.equal(f.store.tasks().length, 0);
  assert.deepEqual(f.h.snapshotSessions().find(s => s.key === key)?.tasks ?? [], []);
});

test("routing guidance separates immediate delegation from deferred jobs, crons and work items", () => {
  assert.match(MAIN_CHAT_WORK_ROUTING, /plugin_dispatch/);
  assert.match(MAIN_CHAT_WORK_ROUTING, /plugin_background_job only for delayed\/deferred/);
  assert.match(MAIN_CHAT_WORK_ROUTING, /crons/);
  assert.match(MAIN_CHAT_WORK_ROUTING, /work items/);
});
