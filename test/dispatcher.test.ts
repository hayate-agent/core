import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Dispatcher } from "../src/dispatcher.js";
import { ExecutionAssessmentHold, ExecutionStore } from "../src/execution.js";

test('an auto-selected alternative retires the exact worker question even after reload',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'bound-choice-')),file=path.join(dir,'ledger');
 const store=new ExecutionStore(file);await store.load();const parent='plugin:workspaces:room';
 const taskRef=await store.enrollTask(parent,'job','choose title','req','operator',1,true);
 const row=await store.submit(parent,'req','choose title','sequential',1,{taskRef,taskId:'job',original:'choose title',depth:0});
 const claim=await store.claim(row.id),intentKey='step:'+row.id+':0:simple';
 await store.workerSession(row.id,claim.token!,'dispatch:'+row.id+':'+claim.token);
 await store.intent(row.id,claim.token!,intentKey,'unsafe');
 const text='Soll die Ansicht den Namen des Workspace-Agenten anzeigen, oder bleibt sie bei Local PI?';
 await store.ask(row.id,claim.token!,text,false,false,{intentKey,report:text});
 let runs=0;const strategy={name:'sequential',version:1,replaySafe:false,async execute(){runs++;return 'done';}};
 const d=new Dispatcher(store,strategy,1,async()=>{},()=>{});await d.start({schedule:false});
 t.after(async()=>{await d.stop();await rm(dir,{recursive:true,force:true})});
 const [q]=d.pendingQuestions(parent);const reply='Name des Workspace-Agenten.';
 const plan=await d.prepareInteraction(parent,row.id,q!.ref,reply,'auto',async()=> 'unknown');
 assert.equal(plan.discuss,false);assert.equal(plan.kind,'answer');
 assert.equal((await d.answerDecision(parent,row.id,q!.ref,reply)).state,'applied');await d.waitForExecution(row.id);
 assert.equal(runs,1);assert.deepEqual(d.pendingQuestions(parent),[]);await d.stop();
 const fresh=new ExecutionStore(file);await fresh.load();const again=new Dispatcher(fresh,strategy,1,async()=>{},()=>{});
 await again.start({schedule:false});try{assert.deepEqual(again.pendingQuestions(parent),[]);assert.equal(fresh.list(parent)[0]!.question?.answer,reply);assert.equal(runs,1)}finally{await again.stop()}
});
test('workspace answers one exact persisted question without touching another assignment',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'question-card-')),file=path.join(dir,'ledger');
  const store=new ExecutionStore(file);await store.load();const parent='plugin:workspaces:room';
  const create=async (name:string)=>{const task=await store.submit(parent,name,name,'sequential');
    const claim=await store.claim(task.id);await store.ask(task.id,claim.token!,name+'?');return task.id;};
  const a=await create('Thinking'), b=await create('Defaults');
  const fresh=new ExecutionStore(file);await fresh.load();
  const d=new Dispatcher(fresh,{name:'sequential',version:1,replaySafe:false,async execute(){return 'done';}},1,async()=>{},()=>{});
  t.after(async()=>{await d.stop();await rm(dir,{recursive:true,force:true});});await d.start({schedule:false});
  const questions=d.pendingQuestions(parent);assert.equal(questions.length,2);
  assert.deepEqual(d.pendingQuestions('plugin:workspaces:else'),[]);
  const q=questions.find(x=>x.id===a)!;assert.equal(q.text,'Thinking?');
  await assert.rejects(d.answerDecision(parent,b,q.ref,'wrong'));
  await assert.rejects(d.answerDecision('plugin:workspaces:else',a,q.ref,'wrong'));
  for(const [text,kind] of [['Warum?','approval'],['Hast du MCP geprüft?','investigation'],['Das stimmt nicht!','objection'],['Ja, aber nur falls möglich','approval'],['Bitte erläutern','uncertain']]){
    const plan=await d.prepareInteraction(parent,a,q.ref,text!,'answer',async()=>kind);
    assert.equal(plan.discuss,true);assert.equal(d.pendingQuestions(parent).length,2);
    assert.equal(fresh.list(parent).find(r=>r.id===a)?.question?.answer,undefined);
  }
  assert.equal((await d.prepareInteraction(parent,a,q.ref,'Ja','ask',async()=>'approval')).discuss,true);
  assert.equal((await d.prepareInteraction(parent,a,q.ref,'public','answer',async()=>'answer')).discuss,false);
  assert.equal((await d.prepareInteraction(parent,a,q.ref,'unsure','answer',async()=>{throw Error('offline')})).discuss,true);
  await d.answerDecision(parent,a,q.ref,'public');await d.waitForExecution(a);
  assert.equal(fresh.list(parent).find(r=>r.id===a)?.question?.answer,'public');
  assert.deepEqual(d.pendingQuestions(parent).map(q=>q.id),[b]);
  await assert.rejects(d.answerDecision(parent,a,q.ref,'stale'));
  assert.equal((await d.answerDecision(parent,a,q.ref,'public')).state,'applied');
  await d.control(parent,b,'pause');assert.deepEqual(d.pendingQuestions(parent),[]);
});

for (const concurrent of [false, true]) test(`routing hold before decision consumption yields only for new steering (concurrent=${concurrent})`, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-decision-hold-"));
  const file = path.join(home, "ledger.json"), store = new ExecutionStore(file);
  await store.load();
  let attempts = 0;
  const dispatcher = new Dispatcher(store, {
    name: "sequential", version: 1, replaySafe: false, decisionBoundary: () => true,
    async execute(task, context) {
      attempts++;
      if (concurrent && attempts === 1)
        await store.recordDecision(task.parent, task.id, "new", "Updated evidence");
      // Bound the old busy loop so a regression fails rather than timing out.
      if (attempts > 2) await context.decisions!();
      throw new ExecutionAssessmentHold("blocked", 0, "Routing no longer permitted");
    },
  }, 1, async () => {}, () => {});
  t.after(async () => { await dispatcher.stop(); await rm(home, { recursive: true, force: true }); });
  const task = await store.submit("parent", "request", "original", "sequential");
  await store.recordDecision(task.parent, task.id, "existing", "Retained evidence");
  await dispatcher.start();
  for (let i = 0; i < 3; i++) {
    await dispatcher.kick();
    await dispatcher.waitForExecution(task.id);
  }
  assert.equal(attempts, concurrent ? 2 : 1);
  const reloaded = new ExecutionStore(file);
  await reloaded.load();
  const [held] = reloaded.list();
  assert.equal(held!.status, "paused");
  assert.equal(held!.diagnosticCode, "assessment-blocked");
  assert.equal(held!.token, undefined);
  assert.deepEqual(held!.decisions?.map(d => d.state), concurrent ? ["pending", "pending"] : ["pending"]);
});

test('scheduler ticks and counts never copy unrelated history; candidates are isolated', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'scheduler-candidates-'));
  const store = new ExecutionStore(path.join(home, 'ledger.json'));
  await store.load();
  const dispatcher = new Dispatcher(store, {name:'direct',version:1,replaySafe:false,
    execute: async task => task.input}, 1, async () => {}, error => assert.fail(String(error)));
  t.after(async () => { await dispatcher.stop(); await rm(home,{recursive:true,force:true}); });
  await dispatcher.start({schedule:false});
  const row = await store.submit('parent','one','original','direct');
  const snapshot = store.schedulingCandidates();
  snapshot[0]!.input = 'mutated';
  store.list = () => assert.fail('copied full history');
  assert.equal(dispatcher.workers.queued,1);
  await dispatcher.kick();
  await dispatcher.waitForExecution(row.id);
  assert.equal(store.findExecution(e => e.id === row.id)?.result, 'original');
  assert.deepEqual(store.schedulingCandidates(), []);
  await dispatcher.kick();
  assert.equal(dispatcher.workers.queued,0);
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('update parks a settled assessment, not an unknown effect, and resumes with no repeat after restart', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dispatcher-update-'));
  const file = path.join(home,'ledger.json');
  const store = new ExecutionStore(file); await store.load();
  const entered = gate(), release = gate();
  let effects = 0, resumed = 0;
  const errors: unknown[] = [];
  const strategy: import('../src/dispatcher.js').DispatcherStrategy = {
    name:'sequential',version:1,replaySafe:false,reconcile:true,
    decisionBoundary: task => task.checkpoint === 'verified receipt',
    async execute(task,ctx) {
      if (task.intent) {
        assert.equal(task.checkpoint,'verified receipt');
        assert.equal(task.intent.key,'publish');
        resumed++;
        await ctx.settleIntent('publish','published','verified result');
        return 'done';
      }
      await ctx.intent('publish','unsafe');
      effects++;
      entered.resolve(); await release.promise;
      await ctx.checkpoint('unknown effect');
      assert.equal(ctx.signal.aborted,false);
      await ctx.checkpoint('verified receipt');
      throw Error('old worker continued after handoff');
    }
  };
  const first=new Dispatcher(store,strategy,1,async()=>{},e=>errors.push(e));
  let second: Dispatcher | undefined;
  t.after(async()=>{release.resolve();await first.stop();await second?.stop();await rm(home,{recursive:true,force:true,maxRetries:3});});
  await first.start(); const task=await first.submit('parent','request','publish');await entered.promise;
  first.drainForUpdate();release.resolve();await until(()=>!first.restartBusy);
  assert.equal(store.list()[0]!.status,'ready');assert.equal(store.list()[0]!.checkpoint,'verified receipt');
  assert.equal(resumed,0);await first.stop();
  const fresh=new ExecutionStore(file);await fresh.load();
  second=new Dispatcher(fresh,strategy,1,async()=>{},e=>errors.push(e));await second.start();
  await second.waitForExecution(task.id);
  assert.equal(fresh.list()[0]!.status,'completed');assert.equal(effects,1);assert.equal(resumed,1);assert.deepEqual(errors,[]);
});

test("dispatcher startup and parent activation bound consecutive interrupted claims without replay", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-restart-cap-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "ledger.json"), strategy = { name: "direct", version: 1, replaySafe: false,
    reconcile: () => ({ action: "continue" as const }), execute: async () => { throw Error("worker must not run"); } };
  let store = new ExecutionStore(file, { workerRetryMax: 3 }); await store.load();
  const task = await store.submit("parent", "request", "work", "direct");
  const first = await store.claim(task.id); await store.intent(task.id, first.token!, "unsafe-effect", "unsafe");
  for (let i = 1; i <= 3; i++) {
    store = new ExecutionStore(file, { workerRetryMax: 3 }); await store.load();
    const dispatcher = new Dispatcher(store, strategy, 1, async () => {}, () => {});
    await dispatcher.start({ schedule: false });
    assert.equal(store.list()[0]!.restarts, i);
    if (i < 3) {
      assert.equal(store.list()[0]!.status, "ready");
      await store.claim(task.id, { strategy: "direct", version: 1, replaySafe: false, reconcile: true });
    } else {
      assert.equal(store.list()[0]!.status, "blocked");
      assert.match(store.list()[0]!.recoveryReason!, /restart limit 3/);
      assert.equal(store.list()[0]!.intent?.key, "unsafe-effect");
      await dispatcher.activateParent("parent");
      assert.equal(store.list()[0]!.status, "blocked", "parent activation must not bypass the limit");
    }
    await dispatcher.stop();
  }
});

test("worker capacity bounds execution, not submission or independent completion delivery", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-parallel-"));
  const store = new ExecutionStore(path.join(home, "ledger.json"));
  await store.load();
  const release = gate();
  const started: string[] = [], delivered: string[] = [], errors: unknown[] = [];
  const dispatcher = new Dispatcher(store, { name: "direct", version: 1, replaySafe: false,
    execute: async task => {
      started.push(task.requestId);
      if (task.requestId === "publisher") await release.promise;
      return task.requestId;
    } }, 2, async event => { delivered.push(event.executionId); }, error => errors.push(error));
  t.after(async () => { release.resolve(); await dispatcher.stop(); await rm(home, { recursive: true, force: true }); });
  await dispatcher.start();
  const publisher = await dispatcher.submit("p", "publisher", "publish");
  const review = await dispatcher.submit("p", "review", "independent review");
  await until(() => delivered.includes(review.id) && dispatcher.workers.active === 1);
  assert.equal(store.list().find(task => task.id === publisher.id)?.status, "running");
  assert.equal(dispatcher.workers.capacity, 2);
  assert.equal(dispatcher.workers.active, 1);
  assert.equal(dispatcher.workers.queued, 0);
  assert.deepEqual(started, ["publisher", "review"]);
  assert.equal(dispatcher.restartBusy, true, "dispatcher still owns a worker outside a chat prompt");
  release.resolve();
  await until(() => delivered.includes(publisher.id) && !dispatcher.restartBusy);
  assert.deepEqual(errors, []);
});

test("full worker pool retains capacity holds and starts them on settlement without ticks", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-pool-"));
  const store = new ExecutionStore(path.join(home, "ledger.json"));
  await store.load();
  const releases = Array.from({ length: 6 }, gate);
  const started: number[] = [];
  const dispatcher = new Dispatcher(store, { name: "direct", version: 1, replaySafe: false,
    execute: async task => { const i = Number(task.input); started.push(i); await releases[i].promise; return "done"; }
  }, 4, async () => {}, error => assert.fail(String(error)));
  t.after(async () => { releases.forEach(item => item.resolve()); await dispatcher.stop(); await rm(home, { recursive: true, force: true }); });
  await dispatcher.start();
  for (let i = 0; i < releases.length; i++) await dispatcher.submit("p", String(i), String(i));
  await until(() => started.length === 4);
  const waiting = () => store.list().filter(row => dispatcher.admission(row) === 'capacity');
  assert.equal(waiting().length,2);
  assert.deepEqual(dispatcher.workers, { capacity: 4, active: 4, queued: 0 });
  releases[2].resolve();
  await until(() => started.includes(4));
  assert.equal(waiting().length,1);
  assert.deepEqual(dispatcher.workers, { capacity: 4, active: 4, queued: 0 });
  assert.equal(store.list().filter(task => task.status === "running").length, 4);
  releases[0].resolve();
  await until(() => started.includes(5));
  assert.deepEqual(dispatcher.workers, { capacity: 4, active: 4, queued: 0 });
});

test("update inventory covers a submission before durable claim and fences new producers", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-admission-"));
  const entered = gate(), release = gate();
  class HeldStore extends ExecutionStore {
    override async submit(...args: Parameters<ExecutionStore["submit"]>) {
      entered.resolve(); await release.promise; return super.submit(...args);
    }
  }
  const store = new HeldStore(path.join(home, "ledger.json"));
  await store.load();
  let fenced = false;
  const dispatcher = new Dispatcher(store, { name: "direct", version: 1, replaySafe: false, execute: async () => "done" },
    1, async () => {}, () => {}, undefined, undefined, () => fenced);
  t.after(async () => { release.resolve(); await dispatcher.stop(); await rm(home, { recursive: true, force: true }); });
  await dispatcher.start();
  const submitting = dispatcher.submit("parent", "request", "work");
  await entered.promise;
  assert.deepEqual(dispatcher.updateBlockers(), ["dispatcher work"]);
  release.resolve(); await submitting;
  await until(() => !dispatcher.updateBlockers().length);
  fenced = true;
  await assert.rejects(dispatcher.submit("parent", "later", "work"), /unavailable/);
  assert.equal(store.list().length, 1);
});
async function until(check: () => boolean): Promise<void> {
  // A deadline, not an iteration count: under CI load a loop of N sleeps is only as long as the machine lets it be.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.fail("Condition did not settle");
}

test("submission during a claim starts in spare capacity without external ticks", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
  let stop = async () => {};
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });
  const entered = gate();
  const release = gate();
  class HeldStore extends ExecutionStore {
    override async claim(...args: Parameters<ExecutionStore["claim"]>) {
      if (this.list().find(task => task.id === args[0])?.requestId === "b") {
        entered.resolve();
        await release.promise;
      }
      return super.claim(...args);
    }
  }
  const store = new HeldStore(path.join(home, "ledger.json"));
  await store.load();
  await store.submit("p", "a", "work a", "direct");
  await store.submit("p", "b", "work b", "direct");
  const started = new Set<string>();
  const errors: unknown[] = [];
  const dispatcher = new Dispatcher(store, {
    name: "direct", version: 1, replaySafe: false,
    execute: async (task, context) => {
      started.add(task.requestId);
      await new Promise<void>(done => {
        if (context.signal.aborted) done();
        else context.signal.addEventListener("abort", () => done(), { once: true });
      });
      return "stopped";
    },
  }, 3, async () => {}, error => errors.push(error));
  stop = async () => { release.resolve(); await dispatcher.stop(); };
  const starting = dispatcher.start();
  await entered.promise;
  const submitted = dispatcher.submit("p", "c", "work c");
  await until(() => store.list().some(task => task.requestId === "c"));
  release.resolve();
  await Promise.all([starting, submitted]);
  await until(() => started.size === 3);
  assert.deepEqual([...started].sort(), ["a", "b", "c"]);
  assert.ok(store.list().every(task => task.status === "running"));
  assert.deepEqual(errors, []);
});

for (const action of ["pause", "cancel"] as const) {
  test(`${action} during an earlier claim does not abort scheduling other tasks`, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
    let stop = async () => {};
    t.after(async () => {
      await stop();
      await rm(home, { recursive: true, force: true });
    });
    const entered = gate();
    const release = gate();
    class HeldStore extends ExecutionStore {
      override async claim(...args: Parameters<ExecutionStore["claim"]>) {
        if (this.list().find(task => task.id === args[0])?.requestId === "a") {
          entered.resolve();
          await release.promise;
        }
        return super.claim(...args);
      }
    }
    const store = new HeldStore(path.join(home, "ledger.json"));
    await store.load();
    await store.submit("p", "a", "a", "direct");
    const controlled = await store.submit("p", "b", "b", "direct");
    await store.submit("p", "c", "c", "direct");
    const started: string[] = [];
    const errors: unknown[] = [];
    const dispatcher = new Dispatcher(store, {
      name: "direct", version: 1, replaySafe: false,
      execute: async (task, context) => {
        started.push(task.requestId);
        await new Promise<void>(done => {
          if (context.signal.aborted) done();
          else context.signal.addEventListener("abort", () => done(), { once: true });
        });
        return "stopped";
      },
    }, 3, async () => {}, error => errors.push(error));
    stop = async () => { release.resolve(); await dispatcher.stop(); };
    const starting = dispatcher.start();
    await entered.promise;
    const controlling = dispatcher.control("p", controlled.id, action);
    await until(() => store.list().find(task => task.id === controlled.id)?.status === (action === "pause" ? "paused" : "cancelled"));
    const submitted = dispatcher.submit("p", "d", "d");
    await until(() => store.list().some(task => task.requestId === "d"));
    release.resolve();
    await Promise.all([starting, controlling, submitted]);
    await until(() => started.length === 3);
    assert.deepEqual(started.sort(), ["a", "c", "d"]);
    assert.deepEqual(errors, []);
  });
}

test("ticks before and during recovery never schedule work", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
  let stop = async () => {};
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });
  const entered = gate(); const release = gate();
  class RecoveringStore extends ExecutionStore {
    override async recover(...args: Parameters<ExecutionStore["recover"]>) {
      entered.resolve(); await release.promise; return super.recover(...args);
    }
  }
  const store = new RecoveringStore(path.join(home, "ledger.json"));
  await store.load(); await store.submit("p", "r", "work", "direct");
  let calls = 0;
  const dispatcher = new Dispatcher(store, { name: "direct", version: 1, replaySafe: false,
    execute: async () => { calls++; return "answer"; } }, 1, async () => {}, () => {});
  let starting: Promise<void> | undefined;
  stop = async () => {
    release.resolve();
    try { await starting; } finally { await dispatcher.stop(); }
  };
  await dispatcher.kick(); assert.equal(calls, 0);
  starting = dispatcher.start(); await entered.promise;
  await dispatcher.kick(); assert.equal(store.list()[0]!.status, "ready");
  await assert.rejects(dispatcher.submit("p", "early", "work"), /unavailable/);
  release.resolve(); await starting;
  await until(() => store.list()[0]!.status === "completed");
  assert.equal(calls, 1);
});

test("claim storage failures are not swallowed as contention", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
  let stop = async () => {};
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });
  class BrokenStore extends ExecutionStore {
    override async claim(..._args: Parameters<ExecutionStore["claim"]>): Promise<never> { throw Error("disk unavailable"); }
  }
  const store = new BrokenStore(path.join(home, "ledger.json"));
  await store.load();
  await store.submit("p", "r", "work", "direct");
  const dispatcher = new Dispatcher(store, {
    name: "direct", version: 1, replaySafe: false, execute: async () => "unexpected",
  }, 1, async () => {}, () => {});
  stop = () => dispatcher.stop();
  await assert.rejects(dispatcher.start(), /disk unavailable/);
  await dispatcher.stop();
});

test("completion during held delivery drains without an external tick", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
  let stop = async () => {};
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });
  const store = new ExecutionStore(path.join(home, "ledger.json"));
  await store.load();
  await store.submit("parent", "request", "work", "direct");
  const entered = gate();
  const release = gate();
  const delivered: string[] = [];
  const errors: unknown[] = [];
  const dispatcher = new Dispatcher(store, {
    name: "direct", version: 1, replaySafe: false,
    execute: async () => "answer",
  }, 1, async event => {
    if (event.type === "accepted") { entered.resolve(); await release.promise; }
    delivered.push(event.type);
  }, error => errors.push(error));
  stop = async () => { release.resolve(); await dispatcher.stop(); };
  await dispatcher.start();
  await entered.promise;
  await until(() => store.list()[0]!.status === "completed");
  assert.ok(store.events().some(event => event.type === "result"));
  release.resolve();
  await until(() => delivered.includes("result") && store.events().length === 0);
  assert.deepEqual(delivered, ["accepted", "status", "result"]);
  assert.deepEqual(errors, []);
});

test("failed delivery retains the same event for explicit retry without spinning", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
  let stop = async () => {};
  t.after(async () => {
    await stop();
    await rm(home, { recursive: true, force: true });
  });
  const store = new ExecutionStore(path.join(home, "ledger.json"));
  await store.load();
  const dispatcher = new Dispatcher(store, {
    name: "direct", version: 1, replaySafe: false, execute: async () => "unused",
  }, 1, async () => { attempts++; if (fail) throw Error("offline"); }, () => {});
  stop = () => dispatcher.stop();
  let attempts = 0;
  let fail = true;
  await store.submit("p", "r", "work", "direct");
  const id = store.events()[0]!.id;
  await assert.rejects(dispatcher.flushEvents(), /offline/);
  assert.equal(attempts, 1);
  assert.equal(store.events()[0]!.id, id);
  fail = false;
  await dispatcher.flushEvents();
  assert.equal(attempts, 2);
  assert.deepEqual(store.events(), []);
  await dispatcher.stop();
});

test("strategy switch keeps retained built-in tasks runnable; new work uses the selected strategy", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
  const store = new ExecutionStore(path.join(home, "ledger.json"));
  await store.load();
  await store.submit("parent", "old", "queued before switch", "direct");
  const ran: string[] = [];
  const direct = { name: "direct", version: 1, replaySafe: false, execute: async () => { ran.push("direct"); return "old done"; } };
  const sequential = { name: "sequential", version: 1, replaySafe: false, reconcile: true, execute: async () => { ran.push("sequential"); return "new done"; } };
  const dispatcher = new Dispatcher(store, sequential, 1, async () => {}, () => {}, undefined, undefined, () => false, [direct, sequential]);
  t.after(async () => { await dispatcher.stop(); await rm(home, { recursive: true, force: true }); });
  await dispatcher.start();
  await until(() => store.list()[0]!.status === "completed");
  const task = await dispatcher.submit("parent", "new", "after switch");
  assert.equal(task.strategy, "sequential");
  await until(() => store.list().every(item => item.status === "completed"));
  assert.deepEqual(ran, ["direct", "sequential"]);
  assert.deepEqual(store.list().map(item => item.result), ["old done", "new done"]);
});

test("unregistered strategy still blocks visibly on recovery", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dispatcher-"));
  const store = new ExecutionStore(path.join(home, "ledger.json"));
  await store.load();
  await store.submit("parent", "old", "queued", "removed-plugin");
  const dispatcher = new Dispatcher(store, { name: "direct", version: 1, replaySafe: false, execute: async () => assert.fail("must not run") }, 1, async () => {}, () => {});
  t.after(async () => { await dispatcher.stop(); await rm(home, { recursive: true, force: true }); });
  await dispatcher.start();
  assert.equal(store.list()[0]!.status, "blocked");
  assert.match(store.list()[0]!.recoveryReason ?? "", /removed-plugin@1 unavailable/);
});
