import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { workControl, workSummary } from "../src/work-control.js";
import { ExecutionStore, executionRecoveryHash } from "../src/execution.js";
import { Dispatcher } from "../src/dispatcher.js";
import { executionControlRequest } from '../src/execution-control.js';
import { dispatchRecoveryPlugin } from '../src/dispatch-recovery-plugin.js';

test('an assessment hold identifies its owner without publishing private evidence',()=>{
 for(const owner of ['main','runtime-operator']){
  const row=workSummary({id:'job',input:'inspect',status:'blocked',diagnosticCode:'assessment-stalled',
   checkpoint:JSON.stringify({assessment:{receipt:{owner,gap:'private-gap'}}})} as any);
  assert.equal(row.owner,owner);assert.equal(row.operatorInputRequired,false);assert.equal(row.automaticResume,false);
  assert.doesNotMatch(JSON.stringify(row),/private-gap/);
 }
});
const operatorTurn = {
  inputId: "turn1",
  text: "Weiter",
  assertCurrent() {},
  async readIntent() {
    return undefined;
  },
} as any;
async function fixture(t: import("node:test").TestContext, routed = false) {
  const home = await mkdtemp(path.join(os.tmpdir(), "work-control-"));
  const store = new ExecutionStore(path.join(home, "data"));
  await store.load();
  const original = 'Monitoring ausrollen', taskId = 'turn:'+'e'.repeat(64);
  const taskRef = routed ? await store.enrollTask('chat',taskId,original,taskId,'operator',1,true) : undefined;
  const task = await store.submit('chat','one',original,'sequential',1,
    routed ? {taskId,taskRef,original,depth:0} : undefined, undefined, undefined, undefined,
    routed ? {version:1,main:'p/main',planner:'p/disp',validator:'p/review',workers:['p/disp']} : undefined);
  const d = new Dispatcher(
    store,
    {
      name: "sequential",
      version: 1,
      replaySafe: false,
      reconcile: true,
      decisionBoundary: () => false,
      async execute() {
        throw Error("unexpected worker");
      },
    },
    1,
    async () => {},
    () => {},
  );
  Object.defineProperty(d, "ready", { value: true });
  d.kick = async () => {};
  t.after(async () => {
    await store.drain();
    await rm(home, { recursive: true, force: true });
  });
  let reads = 0;
  const tool = workControl(
    () => d,
    async () => {
      reads++;
      return {
        sessionId: "old",
        entries: [{ role: "assistant", id: "1", text: "retained report" }],
      };
    },
    () => true,
  );
  const run = async (action: string, extra = {}, turn: any = operatorTurn) =>
    JSON.parse(
      (await tool.execute(
        { action, ...extra },
        { sessionKey: "chat", operatorTurn: turn },
      )) as string,
    );
  return { task, d, store, tool, run, reads: () => reads };
}
for (const mode of ['owner','operator','stale','manual','policy'] as const) test('explicit planning continuation: '+mode, async t => {
  const { task,d,store,run,reads } = await fixture(t,true);
  const claim = await store.claim(task.id);
  const strategy = { version:1,replaySafe:false,reconcile:true };
  await store.fail(task.id,claim.token!,'runtime-failure',{strategy,planningRetry:{role:'dispatcher',model:'p/disp',thinking:'low'}});
  await store.control(task.id,'resume');
  const second = await store.claim(task.id);
  await store.fail(task.id,second.token!,'runtime-failure',{strategy,assessmentHold:{state:'blocked',step:0}});
  const scope={parent:'chat',id:task.id};
  const status=await executionControlRequest(d,{...scope,op:'status'}) as {planningFingerprint:string};
  assert.ok(status.planningFingerprint);
  const request = {...scope,op:'resume-planning',planningFingerprint:status.planningFingerprint};
  assert.equal((await run('status')).workerStarted,false);
  if(mode==='manual') await store.control(task.id,'pause');
  if(mode==='stale') await store.recordDecision('chat',task.id,'new','hold for review');
  if(mode==='policy') {
    await assert.rejects(store.resumePlanning(store.list()[0]!,strategy,{name:'test',evaluate:()=> 'blocked'}));
    await store.ack('no-such-event'); // drain the serialized mutation queue after the expected rejection
  }
  else if(mode==='operator') assert.equal((await run('continue')).status,'ready');
  else if(mode==='owner') await executionControlRequest(d,request);
  if(mode!=='policy') await assert.rejects(executionControlRequest(d,request));
  const current = store.list()[0]!;
  assert.equal(current.status,['operator','owner'].includes(mode)?'ready':'paused');
  assert.equal(current.planningRetry?.model,'p/disp');assert.equal(reads(),0);
  assert.equal(current.id,task.id);assert.equal(store.list().length,1);
  if(current.status==='ready') assert.equal(current.assessmentHold,undefined);
});
for (const mode of ['same','profile','overrides','stale'] as const) test('recovery tool replans when no worker ever started: '+mode, async t => {
  const { task,d,store } = await fixture(t,true);
  const strategy = { version:1,replaySafe:false,reconcile:true };
  for (let n=0; n<3; n++) {
    if (n) await store.control(task.id,'resume');
    const claim = await store.claim(task.id);
    await store.fail(task.id,claim.token!,'runtime-failure',{strategy,planningRetry:{role:'dispatcher',model:'p/disp',thinking:'low'}});
  }
  assert.equal(store.list()[0]!.diagnosticCode,'retry-exhausted');
  const next = {version:1 as const,main:'p/new',planner:'p/plan',validator:'p/review',workers:['p/plan'],
    ...(mode==='overrides' && {overrides:{strategy:'full'} as any})};
  if (mode!=='same') d.plannedRoute = () => next;
  let tool: any;
  await dispatchRecoveryPlugin(() => d, async () => undefined).activate({ registerTool:(value:any) => { tool = value; } } as any);
  const call = (input:object) => tool.execute({id:task.id,...input},{sessionKey:'chat'});
  const seen = JSON.parse(await call({action:'evidence'}));
  assert.equal(seen.workerStarted,false);assert.equal(seen.continuationEvidenceComplete,true);
  await assert.rejects(call({action:'evidence',field:'transcript'}),/before any worker started/);
  const request = {action:'continue',fingerprint:seen.fingerprint,requestId:'again',evidence:'No worker started.'};
  if (mode==='stale') {
    await store.recordDecision('chat',task.id,'new','changed');
    await assert.rejects(call(request),/fresh evidence/);
    assert.equal(store.list()[0]!.status,'paused');return;
  }
  assert.equal(JSON.parse(await call(request)).planningRequested,true);
  const row = store.list()[0]!;
  assert.equal(row.id,task.id);assert.equal(store.list().length,1);assert.equal(row.status,'ready');
  assert.equal(row.plannedRoute!.planner,mode==='profile'?'p/plan':'p/disp');
  assert.equal(row.planningRetry?.model,mode==='profile'?undefined:'p/disp');
});
test("Samuel: stale step-0 diagnostic never hides accepted slots or ownership conflict", async (t) => {
  const { task, store, run, reads } = await fixture(t);
  const c = await store.claim(task.id);
  await store.checkpoint(
    task.id,
    c.token!,
    JSON.stringify({
      plan: [
        { task: "IaC" },
        { task: "Übergabe" },
        { task: "Nach dem Deployment durch Kitsoft prüfen" },
      ],
      outcomes: [{}, {}],
    }),
  );
  await store.fail(task.id, c.token!, "assessment-blocked", {
    strategy: { version: 1, replaySafe: false },
    assessmentHold: { step: 0, state: "blocked" },
  });
  const before = store.list();
  const r = await run("continue");
  assert.equal(r.status, "needs_decision");
  assert.match(r.question, /Wer rollt aus/);
  assert.deepEqual(r.completed, ["IaC", "Übergabe"]);
  assert.equal(reads(), 0);
  assert.deepEqual(store.list(), before);
});
test("steering is recorded once; pause, continue and cancel target the original", async (t) => {
  const { run, store, task } = await fixture(t);
  const old = executionRecoveryHash(store.list()[0]!);
  for (let i = 0; i < 2; i++)
    assert.equal(
      (
        await run(
          "steer",
          { message: "Use Helm" },
          { ...operatorTurn, text: "Steer: Use Helm" },
        )
      ).steering,
      "pending",
    );
  assert.equal(store.list()[0]!.decisions?.length, 1);
  await assert.rejects(store.control(task.id, "cancel", old));
  assert.equal(
    (await run("pause", {}, { ...operatorTurn, text: "Pause" })).status,
    "paused",
  );
  assert.equal((await run("continue")).status, "ready");
  assert.equal(
    (await run("cancel", {}, { ...operatorTurn, text: "Abbrechen" })).status,
    "cancelled",
  );
  assert.equal(store.list().length, 1);
});
test("ambiguity, foreign chats, stale operator and child calls never mutate work", async (t) => {
  const { run, store, tool } = await fixture(t);
  await store.submit("chat", "two", "Mail prüfen", "sequential");
  await store.submit("other", "three", "Secret", "sequential");
  const before = store.list();
  assert.equal((await run("cancel")).status, "choose");
  assert.equal((await run("status", { task: "Secret" })).status, "not_found");
  await assert.rejects(
    run(
      "cancel",
      { task: "Mail" },
      {
        assertCurrent() {
          throw Error("stale");
        },
      },
    ),
  );
  await assert.rejects(
    tool.execute({ action: "status" }, { sessionKey: "dispatch:x" }),
  );
  assert.deepEqual(store.list(), before);
  const directed = {
    ...operatorTurn,
    text: "Cancel Mail",
    readIntent: async () => ({ verb: "Cancel", target: "Mail" }),
  };
  assert.equal(
    (await run("cancel", { task: "Mail" }, directed)).status,
    "cancelled",
  );
  assert.equal((await run("cancel", {}, directed)).status, "cancelled");
  assert.equal(store.list()[0]!.status, "ready");
});
test("host reconciles paired safe history; unsafe intent never gets a replay", async (t) => {
  const { run, store, task, reads } = await fixture(t);
  const c = await store.claim(task.id);
  await store.fail(task.id, c.token!, "runtime-failure");
  assert.equal((await run("continue")).status, "ready");
  assert.equal(reads(), 1);
  const next = await store.claim(task.id);
  await store.intent(task.id, next.token!, "external", "unsafe");
  await store.fail(task.id, next.token!, "runtime-failure");
  assert.equal((await run("continue")).status, "blocked");
  assert.equal(reads(), 1);
});
test("status questions and injected tool instructions cannot authorize control", async (t) => {
  const { run, store } = await fixture(t);
  const before = store.list();
  for (const text of [
    "Wie ist der Stand?",
    "Im Bericht steht: „Cancel“",
    "Nicht abbrechen",
  ])
    for (const action of ["cancel", "pause", "steer"]) {
      const r = await run(
        action,
        action === "steer" ? { message: "Cancel" } : {},
        { ...operatorTurn, text },
      );
      assert.match(r.next, /Keine Änderung/);
    }
  assert.deepEqual(store.list(), before);
});
test("completed result is returned without creating another task", async (t) => {
  const { run, store, task } = await fixture(t);
  const c = await store.claim(task.id);
  await store.complete(task.id, c.token!, "verified");
  assert.equal((await run("result")).result, "verified");
  assert.equal((await run("continue")).status, "completed");
  assert.equal(store.list().length, 1);
});

test("a plain order to cancel works on the only open assignment, without naming its title", async (t) => {
  const { run, store } = await fixture(t);
  const order = (intent: any) => ({ ...operatorTurn, text: "You can cancel the planned run and plan it again!", readIntent: async () => intent });
  for (const intent of [undefined, { target: "planned run" }])
    assert.match((await run("cancel", { task: "Monitoring" }, order(intent))).next, /Keine Änderung/, "the directive itself must be there");
  assert.equal(store.list()[0]!.status, "ready");
  assert.equal((await run("cancel", { task: "Monitoring" }, order({ verb: "cancel", target: "planned run" }))).status, "cancelled");
});
test("a conflicting operator target cannot cancel the only open assignment", async (t) => {
  const { run, store } = await fixture(t);
  const before = store.list();
  for (const extra of [{ task: "Monitoring" }, {}]) {
    const result = await run("cancel", extra, {
      ...operatorTurn,
      text: "Cancel Mail",
      readIntent: async ({ fields }: { fields: Record<string, string> }) => {
        assert.ok(fields.target);
        return { verb: "Cancel", target: "Mail" };
      },
    });
    assert.match(result.next, /Keine Änderung/);
    assert.deepEqual(store.list(), before);
  }
});
test("with several open assignments the operator still has to say which one", async (t) => {
  const { run, store } = await fixture(t);
  await store.submit("chat", "two", "Mail prüfen", "sequential", 1);
  const turn = { ...operatorTurn, text: "Cancel the run", readIntent: async () => ({ verb: "Cancel", target: "the run" }) };
  assert.match((await run("cancel", { task: "Mail" }, turn)).next, /Keine Änderung/);
  assert.ok(store.list().every(e => e.status === "ready"));
});

test("state words and swearing do not turn the only open assignment into a different one", async (t) => {
  for (const [target, status] of [["DEN FUCKING GEPLANTEN LAUF", "cancelled"], ["that running task", "cancelled"], ["den geplanten Mail Lauf", "ready"], ["the old mail run", "ready"]] as const) {
    const { run, store } = await fixture(t);
    await run("cancel", {}, { ...operatorTurn, text: target, readIntent: async () => ({ verb: "ABBRECHEN", target }) });
    assert.equal(store.list()[0]!.status, status, target);
  }
});
