import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";
import { enrollTask, commitTaskOutcome, parkableJobIds, parkJobs, taskOpen, validateTaskBook, type TaskBook } from "../src/task-lifecycle.js";

const HOUR = 3600_000;

function bookWith(states: Array<{ state: "unknown" | "open" | "blocked" | "failed" | "waiting" | "running" | "completed"; job?: boolean; schedule?: boolean }>) {
  const book: TaskBook = { tasks: [], bindings: [] };
  const refs = states.map((s, i) => {
    const ref = enrollTask(book, { sessionKey: `s${i}`, taskId: `t${i}` }, `order ${i}`, `src${i}`, s.schedule ? "schedule" : "operator", 1000, undefined, s.job === false ? undefined : true);
    commitTaskOutcome(book, { ref, expectedRevision: 1, eventId: `o${i}`, technical: { state: s.state } }, 2000);
    return ref;
  });
  return { book, refs };
}

test("only idle background jobs are parkable; running, scheduled, non-job and recent ones are not", () => {
  const { book, refs } = bookWith([
    { state: "blocked" }, { state: "failed" }, { state: "waiting" }, { state: "running" }, { state: "completed" },
    { state: "blocked", schedule: true }, { state: "blocked", job: false },
  ]);
  const now = 1000 + 7 * HOUR;
  assert.deepEqual(parkableJobIds(book, now, 6 * HOUR), [refs[0].id, refs[1].id, refs[2].id, refs[4].id]);
  assert.deepEqual(parkableJobIds(book, 1000 + 5 * HOUR, 6 * HOUR), [], "not before the idle interval");
  assert.throws(() => parkableJobIds(book, now, 0), /Explicit/);
});

test("jobs that never reported a state (unknown/open) and sit idle are parkable too, otherwise they stay 'held' in the Jobs panel forever", () => {
  const { book, refs } = bookWith([{ state: "unknown" }, { state: "open" }, { state: "running" }]);
  assert.deepEqual(parkableJobIds(book, 1000 + 7 * HOUR, 6 * HOUR), [refs[0].id, refs[1].id]);
});

test("parking moves a job to unresolved with a receipt, keeps evidence and is restorable; it never marks it done", () => {
  const { book, refs } = bookWith([{ state: "blocked" }]);
  const task = book.tasks[0];
  const now = 1000 + 7 * HOUR;
  assert.deepEqual(parkJobs(book, new Set([task.id]), now, 6 * HOUR), [task.id]);
  assert.equal(task.operatorStatus, "unresolved");
  assert.equal(taskOpen(book, refs[0]), false);
  assert.equal(task.technical.state, "blocked", "independent technical evidence untouched");
  const last = task.receipts.at(-1)!;
  assert.equal(last.kind, "inactivity");
  assert.equal(last.sourceId, "host-parked-job-policy");
  assert.match(last.reason!, /not completed/);
  validateTaskBook(book);
  assert.deepEqual(parkJobs(book, new Set([task.id]), now, 6 * HOUR), [], "idempotent");
});

test("a finished (completed) job is closed as done, a waiting one without execution is parked as unresolved", () => {
  const { book } = bookWith([{ state: "completed" }, { state: "waiting" }]);
  const now = 1000 + 7 * HOUR;
  assert.deepEqual(parkJobs(book, new Set(book.tasks.map(t => t.id)), now, 6 * HOUR).length, 2);
  assert.equal(book.tasks[0].operatorStatus, "done");
  assert.equal(book.tasks[1].operatorStatus, "unresolved");
  validateTaskBook(book);
});

test("parking only touches the requested ids", () => {
  const { book } = bookWith([{ state: "blocked" }, { state: "failed" }]);
  const now = 1000 + 7 * HOUR;
  assert.deepEqual(parkJobs(book, new Set([book.tasks[1].id]), now, 6 * HOUR), [book.tasks[1].id]);
  assert.equal(book.tasks[0].operatorStatus, "open");
});

test("store: parkTasks is durable, re-validates and is a no-op that does not rewrite the ledger", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "parked-jobs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let at = 1_000_000;
  const store = new ExecutionStore(path.join(dir, "executions.json"), { now: () => at } as never);
  await store.load();
  const ref = await store.enrollTask("workspace:chat", "t:job", "stuck job", "src:job", "operator", undefined, true);
  at += 7 * HOUR;
  // The store only nominates candidates; the host additionally requires "no live execution" (runtime idle) before parking, so a job
  // that never reported a state but is idle for the interval is a candidate, a recent one is not.
  assert.deepEqual(store.parkableJobs(8 * HOUR), [], "not before the idle interval");
  // Park for real once the job is blocked and idle (technical state written through the same mutate path the settlement uses).
  await (store as any).mutate((draft: any) => { commitTaskOutcome(draft.taskBook, { ref, expectedRevision: 1, eventId: "blk", technical: { state: "blocked" } }, at); });
  assert.deepEqual(store.parkableJobs(6 * HOUR), [ref.id]);
  assert.deepEqual(await store.parkTasks([ref.id], 6 * HOUR), [ref.id]);
  assert.equal(store.taskIsOpen(ref), false);
  const reload = new ExecutionStore(path.join(dir, "executions.json"), { now: () => at } as never);
  await reload.load();
  assert.equal(reload.coreTask(ref.id)!.operatorStatus, "unresolved");
  const before = (await stat(path.join(dir, "executions.json"))).mtimeMs;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await store.parkTasks([ref.id], 6 * HOUR), []);
  assert.equal((await stat(path.join(dir, "executions.json"))).mtimeMs, before);
});

test("host tick parks stranded blocked/completed/waiting jobs (default interval) and leaves chat orders open", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "parked-jobs-tick-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let at = 1_000_000;
  const store = new ExecutionStore(path.join(dir, "executions.json"), { now: () => at } as never);
  await store.load();
  const stuck = await store.enrollTask("workspace:chat", "t:stuck", "stuck job", "src:stuck", "operator", undefined, true);
  const waiting = await store.enrollTask("workspace:chat", "t:wait", "waiting job", "src:wait", "operator", undefined, true);
  const chat = await store.enrollTask("workspace:chat", "t:chat", "plain chat order", "src:chat", "operator");
  await (store as any).mutate((draft: any) => {
    commitTaskOutcome(draft.taskBook, { ref: stuck, expectedRevision: 1, eventId: "b", technical: { state: "failed" } }, at);
    commitTaskOutcome(draft.taskBook, { ref: waiting, expectedRevision: 1, eventId: "w", technical: { state: "waiting" } }, at);
  });
  const h = new Harness({ runtime: new FakeRuntime(() => ""), executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  h.onStateChange = async () => {};
  h.orderRuntime=()=> 'in progress'; // a localized label cannot affect typed parking decisions
  await h.tick(); // too recent
  assert.equal(store.taskIsOpen(stuck), true);
  at += 7 * HOUR;
  await h.tick(); await h.stop(0);
  assert.equal(store.taskIsOpen(stuck), false);
  assert.equal(store.coreTask(stuck.id)!.operatorStatus, "unresolved");
  assert.equal(store.taskIsOpen(waiting), false, "a waiting job with no live carrier and no wait condition is stranded too");
  assert.equal(store.taskIsOpen(chat), true);
});

test('project binding survives seven idle hours and restart; missing contact, claim and stop never confer authority', async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'bound-')); t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=1000; const file=path.join(dir,'ledger'), key='plugin:workspaces:room';
  let store=new ExecutionStore(file,{now:()=>now}); await store.load();
  const binding={input:key+':'+ 'a'.repeat(36),task:'task.board.'+'a'.repeat(48),event:118};
  const active=await store.enrollTask(key,'a','Auftrag','a','operator',undefined,true,undefined,binding);
  const expired=await store.enrollTask(key,'b','assignment','b','operator',undefined,true,undefined,{...binding,input:key+':'+ 'b'.repeat(36),event:119,expiresAt:now+HOUR});
  const normal=await store.enrollTask(key,'c','#project','c','operator',undefined,true);
  const concurrent=await store.enrollTask(key,'d','job','d','operator',undefined,true);
  now+=7*HOUR;
  store=new ExecutionStore(file,{now:()=>now}); await store.load();
  const ids=store.parkableJobs(6*HOUR);
  const row=await store.submit(key,'race','job','direct',1,{taskId:'d',taskRef:concurrent,original:'job',depth:0});
  const claim=store.claim(row.id);
  assert.deepEqual(await store.parkTasks(ids,6*HOUR),[normal.id]);await claim;
  assert.equal(store.coreTask(active.id)?.lastOperatorAt,1000);
  assert.equal(store.coreTask(active.id)?.assignment?.event,118);
  assert.equal(store.taskIsOpen(active),true); assert.equal(store.taskIsOpen(expired),false);
  assert.equal(store.coreTask(expired.id)?.operatorStatus,'open');
  await store.revokeAssignment(active,binding.input,118);assert.equal(store.taskIsOpen(active),false);
  await store.decideTask(active,1,'stop','close','stop');assert.equal(store.coreTask(active.id)?.operatorStatus,'done');
});
