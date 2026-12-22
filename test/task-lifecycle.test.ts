import assert from "node:assert/strict";
import { test } from "node:test";
import { heavy } from "./heavy.js";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { renderCompletionPrompt } from "../src/completion-budget.js";
import { PluginHost } from "../src/plugins.js";
import { installCommands } from "../src/commands.js";
import { reclaimTaskBookOffline } from "../src/task-book-maintenance.js";
import { SessionLock } from "../src/session-lock.js";
import { mkdir } from "node:fs/promises";
import { backgroundJobGuidance, offersBackgroundJobs, taskLifecyclePlugin } from "../src/task-lifecycle-plugin.js";
import { orderViews } from "../src/order-views.js";
import { reviewTaskLifecycleProposal } from "../src/task-lifecycle-review.js";
import { DispatcherRuntime } from "../src/dispatcher-runtime.js";
import { FakeRuntime, MemoryChannel, msg, ROOM } from "./fakes.js";
import { enrollTask, operatorTransition, commitTaskOutcome, expireInactiveTasks, taskOpen, validateTaskBook, renderTask, type TaskBook, type TaskTodo } from "../src/task-lifecycle.js";

function fixture() {
  const book: TaskBook = { tasks: [], bindings: [] };
  const ref = enrollTask(book, { sessionKey: "original", taskId: "operator" }, "Fix the owned deliverable", "operator", "operator", 1000);
  return { book, ref, task: book.tasks[0] };
}
const plan = (sourceId = "operator"): TaskTodo[] => ["memory-research", "skill-research", "source-research", "internet-research", "work", "verification", "skill-check", "delivery"].map((kind, i) => ({ id: `todo-${i}`, title: kind, kind: kind as TaskTodo["kind"], status: "open", sourceId }));
async function storeFixture(t: import("node:test").TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "task-book-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json"); const store = new ExecutionStore(file, { now: () => 1000 }); await store.load();
  return { home, file, store };
}

function holdNextPrompt(session: import("./fakes.js").FakeSession) {
  let notifyStarted!: () => void;
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  const release = session.hold(notifyStarted);
  return {
    release,
    async waitForStart() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([started, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Held prompt did not start")), 10_000);
        })]);
      } finally { clearTimeout(timer); }
      assert.equal(session.busy, true);
    },
  };
}

for (const verdict of ['completed','blocked'] as const) test(`silent resumed task uses durable plan outcomes only with independent verdict: ${verdict}`,async t=>{
  const {store}=await storeFixture(t); const key=msg('').sessionKey;
  const ref=await store.enrollTask(key,'original','Verify the deployment','source','operator');
  await store.beginTurn('result',key);
  await store.settleTurn('result',key,{consumed:[],outbox:[],taskOutcome:{ref,expectedRevision:1,eventId:'result',technical:{state:'open'},plan:[{id:'one',sourceId:'source',kind:'verification',title:'Verify deployed revision',status:'done',outcome:'Revision abc matches the running service.'}]}});
  let calls=0;
  const h=new Harness({runtime:new FakeRuntime(),executionStore:store,now:()=>2000,taskLifecycle:{enabled:true,explicitChatJobs:true},assessmentPolicy:()=> 'old',completionCheck:async(_,evidence)=>{
    calls++;assert.match(evidence,/Revision abc matches/);return {state:verdict};
  }});
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};t.after(()=>h.stop(0));
  h.restoreSessions([{key,tasks:[{id:'original',taskRef:ref,original:'Verify the deployment',state:'active',depth:1,recoveryEnrollment:'current',recoveryPolicyStamp:'old',recoveryRetry:{attempts:12,nextAt:999999,diagnostic:'invalid_response'}}]}]);
  await h.recoverTasks(); h.releaseRestored();await h.drained();
  assert.equal(calls,1);assert.equal(store.coreTask(ref.id)?.operatorStatus,verdict==='completed'?'done':'open');
  assert.equal(h.state(key).tasks![0].state,verdict);assert.equal(h.state(key).tasks![0].recoveryRetry,undefined);
});

test("interrupted settlement commits task outcome with the turn", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  await store.beginTurn("interrupted", "room");
  assert.equal(await store.resolveInterruptedTurn("interrupted", "room", 0, {
    consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "interrupted", technical: { state: "blocked", evidence: "Interrupted" } },
  }), "settled");
  const reload = new ExecutionStore(file); await reload.load();
  assert.equal(reload.coreTask(ref.id)!.technical.state, "blocked");
  assert.equal(reload.coreTask(ref.id)!.revision, 2);
  assert.equal(reload.snapshot().turns!.find(turn => turn.id === "interrupted")!.state, "settled");
});

test("stale interrupted outcome settles without changing a closed task", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  await store.beginTurn("interrupted", "room");
  await store.decideTask(ref, 1, "human", "close", "Done");
  assert.equal(await store.resolveInterruptedTurn("interrupted", "room", 0, {
    consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "interrupted", technical: { state: "blocked" } },
  }), "settled");
  const reload = new ExecutionStore(file); await reload.load();
  assert.equal(reload.coreTask(ref.id)!.operatorStatus, "done");
  assert.equal(reload.coreTask(ref.id)!.revision, 2);
  assert.equal(reload.snapshot().turns!.find(turn => turn.id === "interrupted")!.state, "settled");
});

test("stopped interrupted turn cannot change the task outcome", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  await store.beginTurn("interrupted", "room");
  await store.stopTurn("interrupted", "room");
  assert.equal(await store.resolveInterruptedTurn("interrupted", "room", 1, {
    consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "interrupted", technical: { state: "blocked" } },
  }), "settled");
  const reload = new ExecutionStore(file); await reload.load();
  assert.equal(reload.coreTask(ref.id)!.revision, 1);
  const turn = reload.snapshot().turns!.find(item => item.id === "interrupted")!;
  assert.equal(turn.state, "settled");
  assert.equal(turn.settlement!.taskOutcome!.eventId, "interrupted", "outcome remains recorded as evidence without changing the task");
});

test("duplicate interrupted outcome preserves the existing task receipt", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  const data = store.snapshot();
  const outcome = { ref, expectedRevision: 1, eventId: "interrupted", technical: { state: "open" as const } };
  commitTaskOutcome(data.taskBook!, outcome, 1000);
  await writeFile(file, JSON.stringify(data));
  const reload = new ExecutionStore(file); await reload.load();
  await reload.beginTurn("interrupted", "room");
  assert.equal(await reload.resolveInterruptedTurn("interrupted", "room", 0, { consumed: [], outbox: [], taskOutcome: outcome }), "settled");
  const after = new ExecutionStore(file); await after.load();
  assert.equal(after.coreTask(ref.id)!.revision, 2);
  assert.equal(after.snapshot().turns!.find(item => item.id === "interrupted")!.state, "settled");
});

test("conflicting interrupted outcome rolls back the turn settlement", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  const data = store.snapshot();
  commitTaskOutcome(data.taskBook!, { ref, expectedRevision: 1, eventId: "interrupted", technical: { state: "open" } }, 1000);
  await writeFile(file, JSON.stringify(data));
  const reload = new ExecutionStore(file); await reload.load();
  await reload.beginTurn("interrupted", "room");
  await assert.rejects(reload.resolveInterruptedTurn("interrupted", "room", 0, {
    consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "interrupted", technical: { state: "blocked" } },
  }), /Outcome identity conflict/);
  const after = new ExecutionStore(file); await after.load();
  assert.equal(after.coreTask(ref.id)!.revision, 2);
  assert.equal(after.snapshot().turns!.find(item => item.id === "interrupted")!.state, "running");
});

test("failed durable interrupted settlement rolls back the task and turn", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  await store.beginTurn("interrupted", "room");
  const storage = (store as unknown as { storage: { save: (...args: any[]) => Promise<void> } }).storage;
  const save = storage.save;
  storage.save = async () => { throw Error("simulated ledger write failure"); };
  const settlement = { consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "interrupted", technical: { state: "blocked" as const } } };
  await assert.rejects(store.resolveInterruptedTurn("interrupted", "room", 0, settlement), /simulated ledger write failure/);
  assert.equal(store.coreTask(ref.id)!.revision, 1);
  assert.equal(store.turn("interrupted", "room")!.state, "running");
  const reload = new ExecutionStore(file); await reload.load();
  assert.equal(reload.coreTask(ref.id)!.revision, 1);
  assert.equal(reload.turn("interrupted", "room")!.state, "running");
  storage.save = save;
  assert.equal(await store.resolveInterruptedTurn("interrupted", "room", 0, settlement), "settled");
  assert.equal(store.coreTask(ref.id)!.revision, 2);
});

test("operator completion is independent of failed validation, idempotent, and permanent for its generation", () => {
  const { book, ref, task } = fixture();
  commitTaskOutcome(book, { ref, expectedRevision: 1, eventId: "turn", technical: { state: "blocked", evidence: "Approval still missing" } }, 1100);
  operatorTransition(book, ref, 2, "human-done", "close", "Leave it; this topic is done", 1200);
  operatorTransition(book, ref, 2, "human-done", "close", "Leave it; this topic is done", 1200);
  assert.equal(task.operatorStatus, "done"); assert.equal(task.technical.state, "blocked"); assert.equal(task.revision, 3);
  commitTaskOutcome(book, { ref, expectedRevision: 3, eventId: "late-worker", technical: { state: "open" }, plan: plan() }, 1300);
  assert.equal(task.revision, 3); assert.equal(task.plan, undefined); assert.equal(taskOpen(book, ref), false);
  assert.match(renderTask(task), /Auftrag erledigt/); assert.match(renderTask(task), /unabhängig.*blocked/);
  validateTaskBook(book);
});

test("explicit reopening mints a new generation, retaining technical evidence and invalidating old permits", () => {
  const { book, ref, task } = fixture();
  operatorTransition(book, ref, 1, "close", "close", "Done", 1100);
  const next = operatorTransition(book, ref, 2, "reopen", "reopen", "Please reopen this exact order", 1200);
  assert.equal(next.generation, 2); assert.equal(taskOpen(book, ref), false); assert.equal(taskOpen(book, next), true);
  assert.equal(book.bindings[0].ref.generation, 1, "old session permits are not silently upgraded");
  assert.throws(() => operatorTransition(book, ref, 2, "other", "close", "stale", 1300), /stale/);
  assert.throws(() => operatorTransition(book, next, 1, "other", "close", "outdated", 1300), /revision/);
  validateTaskBook(book);
});

test("clarification retains the original request and supplies an authentic source for a new todo", () => {
  const { book, ref, task } = fixture();
  operatorTransition(book, ref, 1, "clarification", "clarify", "Also update the regression skill", 1100);
  assert.equal(task.original, "Fix the owned deliverable"); assert.equal(task.sources[1].text, "Also update the regression skill");
  commitTaskOutcome(book, { ref, expectedRevision: 2, eventId: "turn", technical: { state: "open" },
    plan: [...plan(), { id: "skill-change", kind: "skill-change", title: "Update regression skill", status: "open", sourceId: "clarification" }] }, 1200);
  validateTaskBook(book); assert.equal(task.plan!.length, 9);
});

test("plans need no invented research or skill-check; completed todos remain settled", () => {
  const minimal = fixture();
  commitTaskOutcome(minimal.book, { ref: minimal.ref, expectedRevision: 1, eventId: "minimal", technical: { state: "open" }, plan: plan().filter(t => t.kind === "work") }, 1001);
  validateTaskBook(minimal.book);
  const { book, ref, task } = fixture();
  const initial = plan(); initial[3] = { ...initial[3], status: "omitted", outcome: "No external facts needed; private source-only fix" };
  initial[0] = { ...initial[0], status: "done", outcome: "Existing decisions found; reference memory/decision-1" };
  commitTaskOutcome(book, { ref, expectedRevision: 1, eventId: "first", technical: { state: "open" }, plan: initial }, 1100);
  const replay = structuredClone(initial); replay[0].status = "open";
  assert.throws(() => commitTaskOutcome(book, { ref, expectedRevision: 2, eventId: "recheck", technical: { state: "open" }, plan: replay }, 1200), /settled todos/);
  const noReason = plan(); noReason[0].status = "done";
  assert.throws(() => commitTaskOutcome(book, { ref, expectedRevision: 2, eventId: "no-evidence", technical: { state: "open" }, plan: noReason }, 1200), /outcome/);
  assert.equal(task.plan![0].status, "done");
});

test("outcomes do not change the operator activity clock; explicit inactivity policy closes only non-scheduled orders", () => {
  const { book, ref, task } = fixture();
  enrollTask(book, { sessionKey: "cron:daily", taskId: "occurrence" }, "Explicit daily audit", "cron-occurrence", "schedule", 1000);
  commitTaskOutcome(book, { ref, expectedRevision: 1, eventId: "result", technical: { state: "running" } }, 60000);
  assert.equal(task.lastOperatorAt, 1000);
  assert.throws(() => expireInactiveTasks(book, 61000, 0), /Explicit/);
  assert.deepEqual(expireInactiveTasks(book, 61000, 60000), [ref.id]);
  assert.equal(book.tasks[1].operatorStatus, "open"); assert.equal(task.technical.state, "running");
});

test("unknown historical tasks are quarantined without rewriting their technical evidence", () => {
  const book: TaskBook = { tasks: [], bindings: [] };
  const ref = enrollTask(book, { sessionKey: "old", taskId: "old" }, "Potentially completed days ago", "old", "legacy", 1000);
  assert.equal(taskOpen(book, ref), false); assert.equal(book.tasks[0].operatorStatus, "unresolved");
  assert.equal(enrollTask(book, { sessionKey: "old", taskId: "old" }, "Potentially completed days ago", "old", "operator", 1001).id, ref.id, "new ingress classification cannot reenroll an existing binding");
});

test("task book survives reload without dispatcher; close from another conversation blocks stale child claims", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("first-room", "operator", "Fix without deployment", "operator", "operator");
  const child = await store.submit("first-room", "worker", "bounded work", "direct", 1, { taskId: "operator", original: "Fix without deployment", depth: 0, taskRef: ref });
  await store.decideTask(ref, 1, "operator-done-from-second-room", "close", "This topic is done");
  const reload = new ExecutionStore(file); await reload.load();
  assert.equal(reload.taskIsOpen(ref), false); assert.equal(reload.tasks()[0].operatorStatus, "done");
  await assert.rejects(reload.claim(child.id), /Operator task/);
  assert.equal(reload.list()[0].status, "ready", "closed order does not fabricate worker success/cancel effects");
});

test("plan and technical outcome commit atomically with durable turn settlement and survive a replay", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("main", "operator", "Fix the owned deliverable", "operator", "operator");
  await store.beginTurn("turn-1", "main");
  await store.settleTurn("turn-1", "main", { outbox: [], consumed: [], taskOutcome: { ref, expectedRevision: 1, eventId: "turn-1", technical: { state: "open" }, plan: plan() } });
  const reload = new ExecutionStore(file); await reload.load();
  assert.equal(reload.turn("turn-1", "main")!.state, "settled"); assert.equal(reload.tasks()[0].plan!.length, 8);
  await assert.rejects(reload.settleTurn("turn-1", "main", { outbox: [], consumed: [] }), /already settled/);
  assert.equal(reload.tasks()[0].revision, 2);
});

test("late outcome after operator closure cannot overwrite closure or create todos", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("main", "operator", "Fix", "operator", "operator");
  await store.beginTurn("working", "main"); await store.decideTask(ref, 1, "done", "close", "Done");
  await store.settleTurn("working", "main", { outbox: [], consumed: [], taskOutcome: { ref, expectedRevision: 1, eventId: "working", technical: { state: "completed" }, plan: plan() } });
  assert.equal(store.tasks()[0].operatorStatus, "done"); assert.equal(store.tasks()[0].technical.state, "unknown");
  assert.equal(store.tasks()[0].plan, undefined); assert.equal(store.turn("working", "main")!.state, "settled");
});

test("Core migration fences historical auto-resume before any validator call", async t => {
  const { store } = await storeFixture(t); let checks = 0, turns = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { turns++; return "should not run"; }), executionStore: store, taskLifecycle: { enabled: true },
    completionCheck: async () => { checks++; return { state: "continue", next: "old instruction" }; } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key: "main", tasks: [{ id: "old", original: "Done days ago", state: "active", depth: 0,
    recoveryEnrollment: "current", next: "repeat validation" }] }]);
  await h.recoverTasks(); await h.tick(); await h.drained();
  assert.equal(checks, 0); assert.equal(turns, 0); assert.equal(store.tasks()[0].operatorStatus, "unresolved");
});

test("legacy migration preserves empty-scope records without aborting startup or granting authority", async t => {
  const { store } = await storeFixture(t);
  const h = new Harness({ runtime: new FakeRuntime(() => "must not run"), executionStore: store, taskLifecycle: { enabled: true } });
  let saves = 0; h.onStateChange = async () => { saves++; }; t.after(() => h.stop(0));
  h.restoreSessions([{ key: "main", tasks: [
    { id: "empty", original: "", state: "active", depth: 0, recoveryEnrollment: "current", next: "historical next" },
    { id: "valid", original: "Authentic retained request", state: "blocked", depth: 0 },
  ] }]);
  await h.migrateTaskAuthority();
  const empty = h.sessions.get("main")!.tasks!.find(t => t.id === "empty")!;
  assert.equal(empty.original, ""); assert.equal(empty.next, "historical next");
  assert.equal(empty.recoveryEnrollment, "held-legacy"); assert.equal(empty.recoveryHeldState, "active");
  assert.equal(empty.taskRef, undefined);
  assert.equal(store.tasks().length, 1); assert.equal(store.tasks()[0].original, "Authentic retained request");
  assert.equal(store.tasks()[0].operatorStatus, "unresolved");
  await h.migrateTaskAuthority(); assert.equal(saves, 1);
});

test("simple Main task needs no Dispatcher or plan and closed authority survives session replacement", async t => {
  const { store, file } = await storeFixture(t); let turns = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { turns++; return "42"; }), executionStore: store, taskLifecycle: { enabled: true },
    completionCheck: async () => ({ state: "completed" }) });
  h.onStateChange = async () => {}; h.addChannel(new MemoryChannel()); t.after(() => h.stop(0));
  await h.submit({ ...msg("What is 6 × 7?"), id: "operator" }); await h.drained();
  assert.equal(turns, 1); const task = store.tasks()[0]; assert.equal(task.plan, undefined); assert.equal(task.technical.state, "completed");
  await h.operatorTaskDecision(task.id, "close", "explicit-done", "That's done", "other-room");
  const reload = new ExecutionStore(file); await reload.load(); assert.equal(reload.tasks()[0].operatorStatus, "done");
});

test("planned Main work commits research/skill todos from the same stored outcome without pushing the checklist into chat", async t => {
  const { store } = await storeFixture(t); let h!: Harness;
  const runtime = new FakeRuntime(() => {
    const input = h.sessions.get("mem:room1")!.current!;
    const task = store.tasks().find(t => t.id === input.taskRef!.id)!;
    const todos = plan(task.sources[0].id);
    todos[0] = { ...todos[0], status: "done", outcome: "Existing decision memory/1 read" };
    h.proposeTaskPlan("mem:room1", todos);
    return "Memory checked; implementation remains open.";
  });
  let checked = false;
  h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true }, completionCheck: async input => {
    checked = true; assert.equal(input.completionContext!.retained!.order!.plan!.length, 8);
    assert.equal(input.completionContext!.tasks.length, 1); assert.equal(input.completionContext!.recent.length, 0);
    return { state: "waiting" };
  } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  await h.submit({ ...msg("Implement a multi-step fix"), id: "operator" }); await h.drained();
  assert.equal(checked, true); assert.equal(store.tasks()[0].plan![0].status, "done");
  const kinds = store.tasks()[0].plan!.map(todo => todo.kind);
  for (const kind of ["memory-research", "skill-research", "internet-research", "skill-check"]) assert.ok(kinds.includes(kind as TaskTodo["kind"]), kind);
  assert.equal(channel.sent.filter(s => s.text.includes("Generation 1, Revision")).length, 0, "checklist is pull-only (/orders show)");
});

test("validator adds a scoped todo only from the current settled outcome", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("mem:room1", "original", "Implement a multi-step fix", "original", "operator");
  await store.beginTurn("initial", "mem:room1");
  await store.settleTurn("initial", "mem:room1", { consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "initial", technical: { state: "open" }, plan: plan("original") } });
  let checked = false;
  const h = new Harness({ runtime: new FakeRuntime(() => "Source inspection identified an additional required check"), executionStore: store, taskLifecycle: { enabled: true },
    completionCheck: async input => (checked = true, { state: "waiting", taskPlan: { basisEventId: input.executionTurnId!, todos: [...plan("original"),
      { id: "new-check", title: "Verify identified compatibility requirement", kind: "verification", status: "open", sourceId: "original" }] } }) });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key: "mem:room1", tasks: [{ id: "original", taskRef: ref, original: "Implement a multi-step fix", state: "active", depth: 0,
    anchor: { id: "original", task: "Implement a multi-step fix", receivedAt: 1, replyTo: ROOM } }] }]);
  await h.submit({ ...msg("Continue the authorized task"), id: "original", taskId: "original", taskRef: ref, replyTo: ROOM }); await h.drained();
  assert.equal(checked, true, "validator invoked"); assert.ok(store.coreTask(ref.id)!.plan!.some(todo => todo.id === "new-check"));
  assert.doesNotMatch(channel.sent.map(item => item.text).join("\n"), /new-check/, "plan edits are not pushed into chat");
});

test("late child outcome for an operator-completed order is delivered as evidence without any Main or validator call", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("mem:room1", "operator", "Existing task", "operator", "operator");
  const child = await store.submit("mem:room1", "worker", "work", "direct", 1, { taskId: "operator", original: "Existing task", depth: 0, taskRef: ref,
    anchor: { id: "operator", task: "Existing task", receivedAt: 1, replyTo: ROOM } });
  const running = await store.claim(child.id); await store.complete(child.id, running.token!, "Existing effect verified");
  await store.decideTask(ref, 1, "done", "close", "Done");
  const runtime = new FakeRuntime(() => assert.fail("closed order cannot start a model turn"));
  const h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true }, hostEventAllowed: () => true,
    completionCheck: async () => assert.fail("closed order cannot start a judge") });
  h.onStateChange = async () => {}; const channel = new MemoryChannel(); h.addChannel(channel); t.after(() => h.stop(0));
  await h.submit({ sessionKey: "mem:room1", source: "host", id: "late", hostEvent: { executionId: child.id }, text: "untrusted caller text", replyTo: ROOM });
  await h.drained(); assert.equal(runtime.sessions.size, 0); assert.equal(store.tasks()[0].operatorStatus, "done");
  assert.match(channel.sent[0].text, /Existing effect verified/); assert.doesNotMatch(channel.sent[0].text, /untrusted caller/);
});

test("reopened generation works from a new session without reviving old bound tasks", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("old-room", "old", "Original request", "operator", "operator");
  await store.decideTask(ref, 1, "done", "close", "done");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  await h.operatorTaskDecision(ref.id, "reopen", "fresh-operator", "Reopen the old topic", "new-room");
  assert.equal(store.taskIsOpen(ref), false);
  const task = h.state("new-room").task!; assert.equal(task.taskRef!.id, ref.id); assert.equal(task.taskRef!.generation, 2);
  assert.equal(store.taskBinding("old-room", "old")!.generation, 1); assert.equal(store.taskBinding("new-room", task.id)!.generation, 2);
});

test("plugin supervisor verdict controls real harness plan settlement", async t => {
  for (const allowed of [true, false]) {
    const { store } = await storeFixture(t);
    let h!: Harness;
    let tool: any;
    let proposed: TaskTodo[] = [];
    const runtime = new FakeRuntime(() => (async () => {
      const input = h.state("mem:room1").current!;
      const task = store.coreTask(input.taskRef!.id)!;
      proposed = [{ id: "diagnose", title: "Diagnose", kind: "source-research", status: "done", sourceId: task.sources[0].id, outcome: "Inspected evidence" },
        { id: "resolve", title: "Resolve", kind: "work", status: "running", sourceId: task.sources[0].id }];
      if (allowed) await tool.execute({ action: "propose-plan", id: task.id, plan: proposed }, { sessionKey: "mem:room1" });
      else await assert.rejects(tool.execute({ action: "propose-plan", id: task.id, plan: proposed }, { sessionKey: "mem:room1" }), /Proposal not supported/);
      assert.equal(store.coreTask(task.id)!.plan, undefined, "plan is not committed before settlement");
      return "Work continues";
    })() as unknown as string);
    h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true } });
    h.onStateChange = async () => {}; h.addChannel(new MemoryChannel()); t.after(() => h.stop(0));
    await taskLifecyclePlugin(h, async (_key, proposal, signal) => reviewTaskLifecycleProposal(JSON.stringify({ proposal }), async () => JSON.stringify({ allowed }), signal))
      .activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
    await h.submit({ ...msg("Fix the dashboard"), id: "operator" }); await h.drained();
    assert.deepEqual(store.tasks()[0].plan, allowed ? proposed : undefined);
  }
});

test("failed Main turn cannot commit or display a staged plan", async t => {
  const { store } = await storeFixture(t); let h!: Harness;
  const runtime = new FakeRuntime(() => {
    const input = h.state("mem:room1").current!; const task = store.coreTask(input.taskRef!.id)!;
    h.proposeTaskPlan("mem:room1", plan(task.sources[0].id)); throw Error("real work failed");
  });
  h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; const channel = new MemoryChannel(); h.addChannel(channel); t.after(() => h.stop(0));
  await h.submit({ ...msg("Complex work"), id: "operator" }); await h.drained();
  assert.equal(store.tasks()[0].plan, undefined); assert.equal(store.tasks()[0].technical.state, "failed");
  assert.ok(!channel.sent.some(s => s.text.includes("todo-0")));
});

test("explicit order commands are idempotent and independent of Dispatcher or model review", async t => {
  const { store } = await storeFixture(t); const ref = await store.enrollTask("old-room", "operator", "Original", "operator", "operator");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const plugins = new PluginHost(); await plugins.load([], { agent: "fixture", home: "/tmp", cwd: "/tmp" }, [], [],
    [taskLifecyclePlugin(h, async () => { assert.fail("command must not need model review"); })]);
  const command = plugins.commands.get("orders")!;
  await command.run(`done ${ref.id}`, { sessionKey: "second-room", inputId: "close-request", source: "channel", operatorAuthorized: true });
  await command.run(`done ${ref.id}`, { sessionKey: "second-room", inputId: "close-request", source: "channel", operatorAuthorized: true });
  assert.equal(store.coreTask(ref.id)!.revision, 2);
  await command.run(`reopen ${ref.id}`, { sessionKey: "second-room", inputId: "reopen-request", source: "channel", operatorAuthorized: true });
  await command.run(`reopen ${ref.id}`, { sessionKey: "second-room", inputId: "reopen-request", source: "channel", operatorAuthorized: true });
  assert.equal(store.coreTask(ref.id)!.generation, 2); assert.equal(h.state("second-room").tasks!.length, 1);
});

test("/orders lists the chat's own orders on a WebUI/workspace chat; messengers and /orders all list everything", async t => {
  const { store } = await storeFixture(t);
  const mine = await store.enrollTask("webui:chat-a", "a", "Order from chat A", "a", "operator");
  const other = await store.enrollTask("webui:chat-b", "b", "Order from chat B", "b", "operator");
  const matrix = await store.enrollTask("matrix:!room", "m", "Order from Matrix", "m", "operator");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const plugins = new PluginHost(); await plugins.load([], { agent: "fixture", home: "/tmp", cwd: "/tmp" }, [], [], [taskLifecyclePlugin(h, async () => true)]);
  const orders = plugins.commands.get("orders")!;
  const webui = (args: string, sessionKey = "webui:chat-a") => orders.run(args, { sessionKey, inputId: `in-${args}-${sessionKey}`, source: "channel", operatorAuthorized: true, chatSurface: true }) as Promise<string>;
  const own = await webui("");
  assert.match(own, new RegExp(mine.id)); assert.doesNotMatch(own, new RegExp(other.id)); assert.doesNotMatch(own, new RegExp(matrix.id));
  assert.match(await webui("", "webui:empty"), /Keine Aufträge in diesem Chat/);
  for (const all of [await webui("all"), await orders.run("", { sessionKey: "matrix:!room", source: "channel", operatorAuthorized: true }) as string])
    for (const ref of [mine, other, matrix]) assert.match(all, new RegExp(ref.id));
  await webui(`done ${matrix.id}`);
  assert.equal(store.coreTask(matrix.id)!.operatorStatus, "done", "exact-id decisions work across chats");
});

test("order command cannot rebind or close an unrelated running operator input", async t => {
  const { store } = await storeFixture(t);
  const a = await store.enrollTask("room", "a", "Work A", "a", "operator");
  const b = await store.enrollTask("room", "b", "Work B", "b", "operator");
  await store.decideTask(b, 1, "close-b", "close", "done");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const originalInput = { ...msg("Work A"), sessionKey: "room", taskId: "a", taskRef: a };
  h.state("room").current = originalInput;
  await h.operatorTaskDecision(b.id, "reopen", "command-reopen-b", "reopen B", "room");
  assert.equal(h.state("room").current, originalInput); assert.equal(originalInput.taskRef.id, a.id);
  assert.equal(store.coreTask(a.id)!.operatorStatus, "open"); assert.equal(store.coreTask(b.id)!.generation, 2);
});

test("background input cannot invoke order commands, even if generic command admin configuration is open", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("room", "task", "Original", "task", "operator");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  t.after(() => h.stop(0)); const plugins = new PluginHost();
  await plugins.load([], { agent: "fixture", home: "/tmp", cwd: "/tmp" }, [], [], [taskLifecyclePlugin(h, async () => true)]);
  for (const source of ["cron", "loop", "heartbeat", "host"] as const)
    await assert.rejects(plugins.commands.get("orders")!.run(`done ${ref.id}`, { sessionKey: "room", source }), /Authentic operator/);
  await assert.rejects(plugins.commands.get("orders")!.run(`done ${ref.id}`, { sessionKey: "room", source: "channel" }), /Authentic operator/);
  assert.equal(store.coreTask(ref.id)!.operatorStatus, "open");
});

test("order command dispatch rejects synthetic channel labels under open-admin but accepts real admin ingress", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("mem:room1", "task", "Original", "task", "operator");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; h.addChannel(new MemoryChannel()); t.after(() => h.stop(0));
  const plugins = new PluginHost(); await plugins.load([], { agent: "test", home: "/tmp", cwd: "/tmp" }, [], [], [taskLifecyclePlugin(h, async () => true)]);
  installCommands({ harness: h, admins: ["owner"], openAdmin: true, approvals: { mode: "off", tools: [] }, agent: "test", skills: () => [], reloadSkills: async () => {}, restart: async () => {}, pluginCommands: plugins.commands });
  await h.commandHandler!({ ...msg(`/orders done ${ref.id}`, "owner"), id: "synthetic" });
  assert.equal(store.coreTask(ref.id)!.operatorStatus, "open");
  await h.accept({ ...msg(`/orders done ${ref.id}`, "owner"), id: "real-ingress" }); await h.drained();
  assert.equal(store.coreTask(ref.id)!.operatorStatus, "done");
});

test("external literal orders get immediate check guidance, not operator job authority", async t => {
  const { store } = await storeFixture(t);
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true },
    reportContext: async input => backgroundJobGuidance(input) });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const input = { ...msg("Check the review and sync", "external"), id: "mcp", literal: true as const };
  assert.equal(offersBackgroundJobs(input), false);
  assert.equal(offersBackgroundJobs({ ...input, literal: undefined }), false);
  assert.equal(offersBackgroundJobs({ ...input, literal: undefined, operatorSurface: true }), true);
  const session = await h.sessionFor(input.sessionKey) as import("./fakes.js").FakeSession;
  const held = holdNextPrompt(session);
  try {
    await h.accept(input);
    await held.waitForStart();
    const instructions = session.options.at(-1)?.instructions ?? "";
    assert.match(instructions, /Complete authorized checks now/);
    assert.doesNotMatch(instructions, /plugin_background_job/);
    await assert.rejects(h.scheduleConversationJob(input.sessionKey, "Check later", 1000, "sync"), /live authorized turn/);
    await assert.rejects(h.agentBackgroundJob(input.sessionKey, "list", {}), /live authorized conversation/);
    assert.equal(store.tasks().length, 0);
  } finally { held.release(); }
  await h.drained();
});

test("the agent schedules a follow-up without model approval, and only the due tick executes it", async t => {
  const { store } = await storeFixture(t);
  let now = 10_000;
  const seen: string[] = [];
  let tool: import("../src/plugins.js").PluginTool | undefined;
  const runtime = new FakeRuntime(text => { seen.push(text); return "OK"; });
  const h = new Harness({ runtime, executionStore: store, now: () => now, taskLifecycle: { enabled: true, explicitChatJobs: true },
    reportContext: async input => backgroundJobGuidance(input) });
  await taskLifecyclePlugin(h, async () => { assert.fail("Job creation must not call the lifecycle reviewer"); }).activate({ registerCommand() {}, registerTool(value: import("../src/plugins.js").PluginTool) { if (value.name === "plugin_background_job") tool = value; } } as any);
  assert.ok(tool);
  const args = { task: "Check the CI run", delayMs: 1_800_000, requestId: "ci" };
  await assert.rejects(() => tool!.execute(args, { sessionKey: msg("").sessionKey }), /live authorized turn/);
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const key = msg("").sessionKey;
  const session = await h.sessionFor(key) as import("./fakes.js").FakeSession;
  const { release, waitForStart } = holdNextPrompt(session);
  let id: string;
  try {
    await h.accept({ ...msg("Behebe die CI-Regression #ci", "owner"), id: "schedule-ci", operatorSurface: true });
    await waitForStart();
    assert.match(session.options.at(-1)?.instructions ?? "", /does not need to ask for a job explicitly/);
    assert.doesNotMatch(session.options.at(-1)?.instructions ?? "", /explain.*\/jobs run/);
    await assert.rejects(() => tool!.execute({ ...args, delayMs: -1 }, { sessionKey: key }), /Invalid background-job request/);
    assert.equal(store.tasks().length, 0);
    const receipt = await tool.execute(args, { sessionKey: key });
    const job = JSON.parse(String(receipt));
    id = job.id;
    assert.equal(job.startAt, 1_810_000);
    assert.equal(await tool.execute(args, { sessionKey: key }), receipt);
    assert.equal(store.tasks().length, 2, 'one hidden parent carrier and one derived job');
    const child = store.coreTask(id)!;
    assert.equal(child.sources[0].kind,'derived');
    assert.equal(store.coreTask(child.derivedFrom!.id)?.original, 'Behebe die CI-Regression #ci');
    assert.equal(h.orderRuntime(id), "geplant");
  } finally { release(); }
  await h.drained();
  const recovered: string[] = [];
  const restored = new Harness({ runtime, executionStore: store, now: () => now, taskLifecycle: { enabled: true, explicitChatJobs: true },
    completionCheck: async input => {
      recovered.push(input.text);
      return { state: "completed" };
    } });
  restored.addChannel(new MemoryChannel()); restored.onStateChange = async () => {}; t.after(() => restored.stop(0));
  restored.restoreSessions(h.snapshotSessions());
  now = 1_809_999;
  await restored.recoverTasks();
  restored.releaseRestored();
  await restored.drained();
  assert.deepEqual(recovered, [], "scheduled jobs must not be assessed at startup before the scheduler admits them");
  assert.equal(restored.orderRuntime(id!), "geplant");
  assert.equal(restored.snapshotSessions().find(snapshot => snapshot.key === key)?.tasks?.find(task => task.original === args.task)?.state, "waiting");
  await restored.tick(); await restored.drained();
  assert.equal(seen.length, 1);
  now++;
  await restored.tick(); await restored.drained();
  await restored.tick(); await restored.drained();
  assert.deepEqual(seen, ["Behebe die CI-Regression #ci", "Check the CI run"]);
  assert.equal(store.tasks().length, 2);
});

test('agent controls its conversation jobs and a stopped scheduled job never runs after recovery', async t => {
  const { store, file } = await storeFixture(t);
  let now = 10_000;
  const seen: string[] = [];
  const runtime = new FakeRuntime(text => { seen.push(text); return 'OK'; });
  const h = new Harness({ runtime, executionStore: store, now: () => now, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  let tool: import('../src/plugins.js').PluginTool | undefined;
  await taskLifecyclePlugin(h, async () => true).activate({ registerCommand() {}, registerTool(value: import('../src/plugins.js').PluginTool) { if (value.name === 'plugin_background_job') tool = value; } } as any);
  const key = msg('').sessionKey, session = await h.sessionFor(key) as import('./fakes.js').FakeSession;
  const held = holdNextPrompt(session);
  const otherKey = 'mem:other', otherSession = await h.sessionFor(otherKey) as import('./fakes.js').FakeSession;
  const otherHeld = holdNextPrompt(otherSession);
  await h.accept({ ...msg('Other conversation', 'other'), sessionKey: otherKey, id: 'other-turn', operatorSurface: true }); await otherHeld.waitForStart();
  await h.accept({ ...msg('Schedule a follow-up', 'owner'), id: 'control-turn', operatorSurface: true }); await held.waitForStart();
  const manual = await store.enrollTask(key, 'manual-job', 'Operator job', 'manual-job', 'operator', undefined, true);
  let id: string;
  try {
    const created = JSON.parse(String(await tool!.execute({ task: 'Never run this', delayMs: 1000, requestId: 'create' }, { sessionKey: key })));
    id = created.id;
    assert.deepEqual(JSON.parse(String(await tool!.execute({ action: 'list' }, { sessionKey: key }))).map((j: any) => j.id), [id]);
    assert.equal(JSON.parse(String(await tool!.execute({ action: 'status', id }, { sessionKey: key }))).id, id);
    await assert.rejects(() => tool!.execute({ action: 'status', id }, { sessionKey: otherKey }), /Unknown background job/);
    await assert.rejects(() => tool!.execute({ action: 'stop', id: manual.id, requestId: 'manual-stop' }, { sessionKey: key }), /Unknown background job/);
    assert.equal(store.coreTask(manual.id)!.operatorStatus, 'open');
    assert.match(String(await tool!.execute({ action: 'pause', id }, { sessionKey: key })), /Paused/);
    const before = store.coreTask(id)!;
    assert.match(String(await tool!.execute({ action: 'steer', id, text: 'Updated follow-up' }, { sessionKey: key })), /Steering saved/);
    const steered = store.coreTask(id)!;
    assert.equal(steered.sources.at(-1)?.kind, 'derived');
    assert.equal(steered.receipts.at(-1)?.kind, 'agent-steer');
    assert.equal(steered.lastOperatorAt, before.lastOperatorAt);
    assert.match(String(await tool!.execute({ action: 'resume', id, requestId: 'resume' }, { sessionKey: key })), /Resumed/);
    // Hold durable closure after stop has fenced the runtime; a concurrent resume must not
    // restart the job in the gap between the two persisted operations.
    const transition = store.agentJobTransition.bind(store);
    let entered!: () => void, releaseClose!: () => void;
    const atClose = new Promise<void>(resolve => { entered = resolve; });
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
    store.agentJobTransition = async (...args) => { if (args[2] === 'close') { entered(); await closeGate; } return transition(...args); };
    const stopping = tool!.execute({ action: 'stop', id, requestId: 'stop' }, { sessionKey: key });
    await atClose;
    const resuming = tool!.execute({ action: 'resume', id, requestId: 'racing-resume' }, { sessionKey: key }).then(() => 'resumed', () => 'rejected');
    await new Promise(resolve => setTimeout(resolve, 25));
    releaseClose();
    assert.match(String(await stopping), /Job ended/);
    assert.equal(await resuming, 'rejected');
    store.agentJobTransition = transition;
    assert.match(String(await tool!.execute({ action: 'stop', id, requestId: 'stop' }, { sessionKey: key })), /Job ended/);
    await assert.rejects(() => tool!.execute({ action: 'stop', id, requestId: 'different-stop' }, { sessionKey: key }), /ended/);
    assert.equal(store.coreTask(id)!.operatorStatus, 'done');
    assert.equal(store.coreTask(id)!.receipts.at(-1)?.kind, 'agent-close');
    assert.equal(store.coreTask(id)!.lastOperatorAt, before.lastOperatorAt);
  } finally { held.release(); otherHeld.release(); }
  await h.drained();
  const snapshot = structuredClone(h.snapshotSessions());
  const reloaded = new ExecutionStore(file, { now: () => now }); await reloaded.load();
  const restored = new Harness({ runtime, executionStore: reloaded, now: () => now, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  restored.addChannel(new MemoryChannel()); restored.onStateChange = async () => {}; t.after(() => restored.stop(0));
  restored.restoreSessions(snapshot); now += 2000; await restored.recoverTasks(); restored.releaseRestored(); await restored.tick(); await restored.drained();
  assert.equal(reloaded.coreTask(id!)!.operatorStatus, 'done');
  assert.ok(!seen.includes('Never run this'));
});

test('active derived turn and its dispatcher worker lose tool authority when the parent closes', async t => {
  const {store}=await storeFixture(t), key=msg('').sessionKey;
  const parent=await store.enrollTask(key,'order','approved inspection','op','operator');
  const child=await store.enrollTask(key,'job','poll','derived','derived',undefined,true,parent);
  const h=new Harness({runtime:new FakeRuntime(),executionStore:store,taskLifecycle:{enabled:true,explicitChatJobs:true}});
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};t.after(()=>h.stop(0));
  h.restoreSessions([{key,tasks:[{id:'order',taskRef:parent,original:'approved inspection',state:'active',depth:0,recoveryEnrollment:'current'},
    {id:'job',taskRef:child,backgroundParent:'order',backgroundParentRef:parent,original:'poll',state:'active',depth:0,recoveryEnrollment:'current'}]}]);
  const input={...msg('poll'),taskId:'job',taskRef:child};
  h.state(key).current=input;
  const worker=await store.submit(key,'worker','poll','direct',1,{taskId:'job',taskRef:child,original:'poll',depth:0});
  const workerKey=`dispatch:${worker.id}:${(await store.claim(worker.id)).token}`;
  const {Subagents}=await import('../src/subagents.js');
  const children=new Subagents(h,async()=>{});
  children.restore([{id:'probe',sessionKey:'subagent:probe',parent:key,parentTaskId:'job',taskRef:child,dependency:worker.dependency,state:'running',expiresAt:Date.now()+60000,handover:'poll'}] as never);
  children.beforeTurn('subagent:probe');
  children.restore([{...children.snapshot()[0],id:'legacy',sessionKey:'subagent:legacy',dependency:undefined}]);
  assert.throws(()=>children.beforeTurn('subagent:legacy'),/Missing derived subagent ancestry/);
  h.guardTaskAuthority(input);h.guardDerivedTool(key);h.guardDerivedTool(workerKey);
  await store.decideTask(parent,store.coreTask(parent.id)!.revision,'stop','close','done');
  assert.throws(()=>h.guardTaskAuthority(input),/parent authority revoked/);
  assert.throws(()=>h.guardDerivedTool(key),/parent authority revoked/);
  assert.throws(()=>h.guardDerivedTool(workerKey),/parent authority revoked/);
  assert.throws(()=>children.beforeTurn('subagent:probe'),/parent authority revoked/);
  h.state(key).current=undefined;
});

test('approved maintenance returns from a read-only poll after restart without replay', async t => {
  const { store, file } = await storeFixture(t);
  const key = msg('').sessionKey, original = 'Patch test hosts A and B, then restart both? JA!', probe = 'Poll only. No restarts here.';
  let now = 10000, checks = 0, parentChecks = 0, restarts = 0;
  const initial = new FakeRuntime(() => 'Poll scheduled.');
  const h = new Harness({runtime:initial, executionStore:store, now:()=>now,taskLifecycle:{enabled:true,explicitChatJobs:true},completionCheck:async()=>({state:'completed'})});
  h.addChannel(new MemoryChannel()); h.onStateChange=async()=>{}; t.after(()=>h.stop(0));
  const held=holdNextPrompt(await h.sessionFor(key) as import('./fakes.js').FakeSession);
  await h.accept({...msg(original,'owner'),id:'approved',operatorSurface:true});await held.waitForStart();
  try { await h.scheduleConversationJob(key,probe,1000,'monitor'); } finally { held.release(); }
  await h.drained();
  const snapshot=structuredClone(h.snapshotSessions());
  const ledger = new ExecutionStore(file,{now:()=>now}); await ledger.load();
  const child=ledger.tasks().find(row=>row.original===probe)!;
  assert.equal(child.sources[0].kind,'derived'); assert.equal(ledger.coreTask(child.derivedFrom!.id)?.operatorStatus,'open');
  const runtime=new FakeRuntime(text=>{ if(text===probe){checks++;return 'Both patches installed; no reboot performed.';} restarts++;return 'Both test hosts verified.'; });
  const next=new Harness({runtime,executionStore:ledger,now:()=>now,taskLifecycle:{enabled:true,explicitChatJobs:true},completionCheck:async(input,report)=>{
    if(input.text===original && report.includes('childReportsNotAuthority')) { parentChecks++; assert.match(report,/JA!/);assert.match(report,/Both patches installed/);return {state:'continue',next:'Verify both states and finish the authorized test reboots once.'}; }
    return {state:'completed'};
  }});
  next.addChannel(new MemoryChannel());next.onStateChange=async()=>{};t.after(()=>next.stop(0));
  next.restoreSessions(snapshot);await next.recoverTasks();next.releaseRestored();
  for(let i=0;i<6;i++){now+=2000;await next.tick();await next.drained();}
  assert.equal(checks,1);assert.equal(parentChecks,1,JSON.stringify(next.state(key).tasks?.map(t=>[t.state,t.awaitingFollowUp,t.followUpEvidence,t.recoveryRetry,t.closureOnly,t.recoveryAttentionId,t.supervisorDecision])));assert.equal(restarts,1);
  assert.equal(ledger.coreTask(child.derivedFrom!.id)?.operatorStatus,'done');
});

test("a turn of an open order (cron occurrence or continuation) can defer a bounded follow-up job", async t => {
  const { store } = await storeFixture(t);
  let now = 10_000;
  const seen: string[] = [];
  let tool: import("../src/plugins.js").PluginTool | undefined;
  const runtime = new FakeRuntime(text => { seen.push(text); return "OK"; });
  const h = new Harness({ runtime, executionStore: store, now: () => now, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  await taskLifecyclePlugin(h, async () => true).activate({ registerCommand() {}, registerTool(value: import("../src/plugins.js").PluginTool) { if (value.name === "plugin_background_job") tool = value; } } as never);
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const key = msg("").sessionKey;
  const ref = await store.enrollTask(key, "order", "Ship the release and verify the rollout", "order", "operator");
  await h.sessionFor(key);
  h.restoreSessions([{ key, tasks: [{ id: "order", taskRef: ref, original: "Ship the release and verify the rollout", state: "active", depth: 1, recoveryEnrollment: "current" }] }]);
  h.releaseRestored();
  const live = (h as unknown as { sessions: Map<string, { current?: unknown }> }).sessions.get(key)!;
  live.current = { id: "order:cont", sessionKey: key, source: "cron", text: "Continue the order", taskId: "order", taskRef: ref, continuationDepth: 1 };
  assert.match(backgroundJobGuidance({ source: "cron", sessionKey: key, taskRef: ref }), /plugin_background_job/);
  assert.equal(backgroundJobGuidance({ source: "cron", sessionKey: key }), "");
  assert.equal(backgroundJobGuidance({ source: "cron", sessionKey: "dispatch:x", taskRef: ref }), "");
  const first = JSON.parse(String(await tool!.execute({ task: "Verify the rollout", delayMs: 600_000, requestId: "verify" }, { sessionKey: key }))) as { id: string; startAt: number };
  assert.equal(first.startAt, 610_000);
  for (const n of [2, 3]) await tool!.execute({ task: `Follow-up ${n}`, delayMs: 600_000, requestId: `f${n}` }, { sessionKey: key });
  await assert.rejects(() => tool!.execute({ task: "Follow-up 4", delayMs: 600_000, requestId: "f4" }, { sessionKey: key }), /follow-up limit/);
  await assert.rejects(() => tool!.execute({ task: "Worker job", delayMs: 0, requestId: "w" }, { sessionKey: "dispatch:worker" }), /live authorized turn/);
  live.current = undefined;
  await h.drained();
  await assert.rejects(() => tool!.execute({ task: "Idle", delayMs: 0, requestId: "idle" }, { sessionKey: key }), /live authorized turn/);
  assert.equal(h.orderRuntime(first.id), "geplant");
  now = 610_001;
  await h.tick(); await h.drained();
  assert.ok(seen.includes("Verify the rollout"), "the deferred follow-up runs when due");
});

test("a stopped or closed order cannot defer background jobs from its turns", async t => {
  const { store } = await storeFixture(t);
  let tool: import("../src/plugins.js").PluginTool | undefined;
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  await taskLifecyclePlugin(h, async () => true).activate({ registerCommand() {}, registerTool(value: import("../src/plugins.js").PluginTool) { if (value.name === "plugin_background_job") tool = value; } } as never);
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const key = msg("").sessionKey;
  const ref = await store.enrollTask(key, "order", "Closed order", "order", "operator");
  await store.decideTask(ref, store.coreTask(ref.id)!.revision, "close-1", "close", "done");
  const session = await h.sessionFor(key) as import("./fakes.js").FakeSession;
  const { release, waitForStart } = holdNextPrompt(session);
  try {
    h.restoreSessions([{ key, tasks: [{ id: "order", taskRef: ref, original: "Closed order", state: "active", depth: 1, recoveryEnrollment: "current" }] }]);
    (h as unknown as { sessions: Map<string, { current?: unknown }> }).sessions.get(key)!.current =
      { id: "c", sessionKey: key, source: "cron", text: "x", taskId: "order", taskRef: ref, continuationDepth: 1 };
    await assert.rejects(() => tool!.execute({ task: "Later", delayMs: 0, requestId: "later" }, { sessionKey: key }), /live authorized turn/);
  } finally { release(); }
  assert.equal(store.tasks().length, 1);
  void waitForStart;
});

for (const end of ["closed", "stopped", "stopped while queued"] as const) test(`a follow-up job of an order that is ${end} before it is due never runs`, async t => {
  const { store } = await storeFixture(t);
  let tool: import("../src/plugins.js").PluginTool | undefined, now = 1_000_000;
  const runtime = new FakeRuntime(text => `Reply: ${text}`);
  const h = new Harness({ runtime, executionStore: store, now: () => now, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  await taskLifecyclePlugin(h, async () => true).activate({ registerCommand() {}, registerTool(value: import("../src/plugins.js").PluginTool) { if (value.name === "plugin_background_job") tool = value; } } as never);
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const key = msg("").sessionKey;
  const ref = await store.enrollTask(key, "order", "Open order", "order", "operator");
  const session = await h.sessionFor(key) as import("./fakes.js").FakeSession;
  const { release } = holdNextPrompt(session);
  try {
    h.restoreSessions([{ key, tasks: [{ id: "order", taskRef: ref, original: "Open order", state: "active", depth: 1, recoveryEnrollment: "current" }] }]);
    (h as unknown as { sessions: Map<string, { current?: unknown }> }).sessions.get(key)!.current =
      { id: "c", sessionKey: key, source: "cron", text: "x", taskId: "order", taskRef: ref, continuationDepth: 1 };
    await tool!.execute({ task: "Check run 5 later", delayMs: 60_000, requestId: "later" }, { sessionKey: key });
  } finally { release(); }
  (h as unknown as { sessions: Map<string, { current?: unknown }> }).sessions.get(key)!.current = undefined;
  const job = h.state(key).tasks!.find(task => task.backgroundParent === "order")!;
  assert.ok(job, "the follow-up was scheduled");
  if (end === "stopped while queued") {
    // The job's start input is already queued (consumed timer, e.g. a restored inbox) behind a running
    // turn; the order stops before the job's own turn begins.
    const held = holdNextPrompt(session);
    void h.submit({ ...msg("Another question"), id: "busy" }); await held.waitForStart();
    const live = h.state(key), queued = live.tasks!.find(task => task.id === job.id)!;
    queued.backgroundStartAt = undefined; queued.state = "active";
    live.queue.push({ id: `${job.id}:start`, sessionKey: key, source: "channel", explicitBackgroundJob: true, taskId: job.id,
      taskRef: queued.taskRef, completionAnchor: queued.anchor, replyTo: queued.anchor?.replyTo, text: queued.original });
    live.tasks!.find(task => task.id === "order")!.state = "stopped";
    held.release(); await h.drained();
  } else {
    if (end === "closed") await store.decideTask(ref, store.coreTask(ref.id)!.revision, "close-1", "close", "done");
    else h.state(key).tasks!.find(task => task.id === "order")!.state = "stopped";
    now += 120_000; await h.tick(); await h.drained();
  }
  assert.equal([...runtime.sessions.values()].some(item => item.prompts.some(prompt => prompt.includes("Check run 5 later"))), false, "the revoked follow-up did not run");
  assert.equal(h.state(key).tasks!.find(task => task.id === job.id)?.state, "stopped");
});

test("explicit jobs: ordinary turns and steering retain chat but create no managed order", async t => {
  const { store, file } = await storeFixture(t);
  const runtime = new FakeRuntime(text => `Reply: ${text}`);
  const checked: string[] = [];
  const h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true },
    completionCheck: async input => { checked.push(input.text); return { state: "completed" }; } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  installCommands({ harness: h, admins: ["owner"], approvals: { mode: "off", tools: [] }, agent: "test", skills: () => [], reloadSkills: async () => {}, restart: async () => {} });
  const key = msg("").sessionKey;
  const session = await h.sessionFor(key) as import("./fakes.js").FakeSession;
  const { release, waitForStart } = holdNextPrompt(session);
  try {
    await h.accept({ ...msg("Read this", "owner"), id: "chat-1" });
    await waitForStart();
    await h.accept({ ...msg("Actually use the second example", "owner"), deliveryMode: "steer", id: "chat-2" });
    assert.match(session.steered.join("\n"), /second example/);
  } finally { release(); }
  await h.drained();
  await h.accept({ ...msg("What's the status?", "owner"), id: "chat-3" }); await h.drained();
  await h.accept({ ...msg("/jobs run Not authorized", "guest"), id: "guest-job" }); await h.drained();
  assert.equal(store.tasks().length, 0);
  assert.deepEqual(checked, []);
  assert.ok(channel.sent.some(item => item.text.includes("What's the status?")));
  const old = await store.enrollTask(key, "legacy-chat", "Old chat order", "old-chat", "operator");
  await h.accept({ ...msg("/jobs run Check build output", "owner"), id: "job-1" }); await h.drained();
  await h.accept({ ...msg("/jobs run Check build output", "owner"), id: "job-1" }); await h.drained();
  assert.deepEqual(checked, ["Check build output"]);
  assert.equal(store.tasks().length, 2);
  const reloaded = new ExecutionStore(file); await reloaded.load();
  assert.equal(reloaded.coreTask(old.id)?.operatorStatus, "open", "legacy evidence is not changed");
  assert.deepEqual(orderViews(reloaded, undefined, undefined, true).list(key).map(item => item.original), ["Check build output"]);
  assert.deepEqual(orderViews(reloaded, undefined, undefined, true).list("mem:other"), []);
});

test("pausing an explicit wait preserves its checkpoint and does not create another order", async t => {
  const { store } = await storeFixture(t);
  let now = 1_000;
  const key = msg("").sessionKey;
  const ref = await store.enrollTask(key, "monitor", "Monitor CI", "monitor", "operator", undefined, true);
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, now: () => now,
    taskLifecycle: { enabled: true, explicitChatJobs: true } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key, tasks: [{ id: "monitor", taskRef: ref, original: "Monitor CI", state: "waiting", depth: 0,
    next: "Check CI status", wait: { reason: "CI running", nextAt: 60_000, deadline: 180_000 } }] }]);
  installCommands({ harness: h, admins: ["owner"], approvals: { mode: "off", tools: [] }, agent: "test", skills: () => [], reloadSkills: async () => {}, restart: async () => {} });
  await h.accept({ ...msg(`/jobs pause ${ref.id}`, "owner"), id: "pause" }); await h.drained();
  assert.equal(h.orderRuntime(ref.id), "pausiert");
  now = 65_000;
  await h.tick(); await h.drained();
  assert.equal(h.orderRuntime(ref.id), "pausiert", "due timer does not run while paused");
  now = 10_000;
  await h.accept({ ...msg(`/jobs resume ${ref.id}`, "owner"), id: "resume" }); await h.drained();
  assert.equal(h.orderRuntime(ref.id), "wartet");
  assert.equal(store.tasks().length, 1);
  await h.accept({ ...msg(`/jobs stop ${ref.id}`, "owner"), id: "stop" }); await h.drained();
  assert.equal(h.orderRuntime(ref.id), "gestoppt");
});

test("oversized order constraints fail assessment packaging closed, never fall back to a planless prompt", () => {
  const input = { ...msg("Original"), completionContext: { recent: [], tasks: [], retained: { original: "Original", technical: {},
    order: { id: "order", generation: 1, revision: 1, operatorStatus: "open", sources: [{ id: "clarification", text: "Private-only no-deploy ".repeat(10000) }] } } } };
  const rendered = renderCompletionPrompt((i, reply, auth) => JSON.stringify({ auth, context: i.completionContext, reply }), input, "Done", { task: "Original" }, () => 1000);
  assert.equal(rendered, undefined);
});

test("large historical book is paged durably; later enrollments, lookup, restart and closure remain functional", heavy(), async t => {
  const { store, file } = await storeFixture(t);
  const initial = await store.enrollTask("room", "seed", "Original", "seed", "operator");
  const ledger = store.snapshot(); const book = ledger.taskBook!;
  for (let i = 0; i < 10050; i++) {
    const seed = structuredClone(book.tasks[0]); seed.id = `historic-${i}`; seed.operatorStatus = "done";
    book.tasks.push(seed); book.bindings.push({ sessionKey: "history", taskId: `input-${i}`, ref: { id: seed.id, generation: 1 } });
  }
  ledger.taskBook = book; await writeFile(file, JSON.stringify(ledger));
  const loaded = new ExecutionStore(file); await loaded.load();
  const next = await loaded.enrollTask("new-room", "new-request", "A new order", "new-request", "operator");
  assert.equal(loaded.taskIsOpen(initial), true); assert.equal(loaded.taskIsOpen(next), true);
  const raw = JSON.parse(await readFile(file, "utf8")); assert.ok(raw.document.taskBookRef); assert.equal(raw.document.taskBook, undefined);
  assert.ok((await readFile(file)).length < 20000, "history is outside the root ledger");
  const again = new ExecutionStore(file); await again.load();
  assert.equal(again.coreTask("historic-9999")!.operatorStatus, "done"); assert.equal(again.taskBinding("history", "input-9999")!.id, "historic-9999");
  await again.decideTask(next, 1, "done", "close", "finished");
  assert.equal(again.taskIsOpen(next), false); assert.equal(again.taskBinding("new-room", "new-request")!.id, next.id);
});

test("long original operator request is retained exactly across durable restart", async t => {
  const { store, file } = await storeFixture(t); const original = "Long authoritative request. ".repeat(5000);
  const ref = await store.enrollTask("room", "long", original, "long", "operator");
  const loaded = new ExecutionStore(file); await loaded.load();
  assert.equal(loaded.coreTask(ref.id)!.original, original); assert.equal(loaded.coreTask(ref.id)!.sources[0].text, original);
});

test("offline page reclamation requires the home lock and preserves the committed task", async t => {
  const { store, file } = await storeFixture(t); const home = path.dirname(file);
  await mkdir(path.join(home, "local-sessions"), { recursive: true });
  const ref = await store.enrollTask("room", "task", "Original", "task", "operator");
  await store.decideTask(ref, 1, "done", "close", "finished");
  const lock = await SessionLock.acquire(path.join(home, "local-sessions", "home.lock"));
  await assert.rejects(reclaimTaskBookOffline(home), /already open/); await lock.release();
  assert.ok(await reclaimTaskBookOffline(home) >= 1);
  const reload = new ExecutionStore(file); await reload.load(); assert.equal(reload.coreTask(ref.id)!.operatorStatus, "done");
});

test("multiple near-limit escaped requests remain separately readable without oversized pages", heavy(), async t => {
  const { store, file } = await storeFixture(t);
  const original = "\u0001".repeat(16 * 1024 * 1024);
  const first = await store.enrollTask("room", "large-1", original, "large-1", "operator");
  const second = await store.enrollTask("room", "large-2", original, "large-2", "operator");
  await store.decideTask(first, 1, "close-large", "close", "done");
  const loaded = new ExecutionStore(file); await loaded.load();
  assert.equal(loaded.coreTask(first.id)!.original, original); assert.equal(loaded.coreTask(second.id)!.original, original);
  assert.equal(loaded.coreTask(first.id)!.operatorStatus, "done");
});

test("receipt capacity archives exact originals and cannot block operator closure", async t => {
  const { store, file } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  const data = store.snapshot();
  for (let i = 1; i <= 511; i++) commitTaskOutcome(data.taskBook, { ref, expectedRevision: i, eventId: `progress-${i}`, technical: { state: "open" } }, 1000 + i);
  assert.equal(data.taskBook.tasks[0].receipts.length, 512); await writeFile(file, JSON.stringify(data));
  const reload = new ExecutionStore(file); await reload.load();
  await reload.decideTask(ref, 512, "operator-final", "close", "This is done");
  assert.equal(reload.coreTask(ref.id)!.operatorStatus, "done");
  assert.ok(reload.coreTask(ref.id)!.receiptArchive!.count > 0); assert.ok(reload.coreTask(ref.id)!.receipts.length < 480);
  await reload.beginTurn("progress-1", "room");
  await assert.rejects(reload.resolveInterruptedTurn("progress-1", "room", 0, { consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "progress-1", technical: { state: "blocked" } } }), /Archived outcome identity conflict/);
  assert.equal(reload.snapshot().turns!.find(turn => turn.id === "progress-1")!.state, "running");
  assert.equal(await reload.resolveInterruptedTurn("progress-1", "room", 0, { consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: "progress-1", technical: { state: "open" } } }), "settled");
  assert.equal(reload.coreTask(ref.id)!.operatorStatus, "done"); assert.equal(reload.coreTask(ref.id)!.revision, 513);
});

test("plan changes are never pushed into a chat conversation; only API progress receives the checklist", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  await store.beginTurn("turn", "room");
  const chat = await store.settleTurn("turn", "room", { consumed: [], outbox: [], taskPresentation: { to: ROOM },
    taskOutcome: { ref, expectedRevision: 1, eventId: "turn", technical: { state: "open" }, plan: plan() } });
  assert.deepEqual(chat.outbox, [], "a Matrix/chat operator pulls the checklist via /orders show");
  assert.equal(store.coreTask(ref.id)!.plan!.length, 8, "the plan itself is still committed");
  const api = await store.enrollTask("api:run", "operator", "Original", "operator", "operator");
  await store.beginTurn("turn2", "api:run");
  const result = await store.settleTurn("turn2", "api:run", { consumed: [], outbox: [], taskPresentation: { to: { channel: "api", target: "run" } },
    taskOutcome: { ref: api, expectedRevision: 1, eventId: "turn2", technical: { state: "open" }, plan: plan() } });
  assert.equal(result.outbox.length, 1); assert.equal(result.outbox[0].presentation, "progress");
});

test("a queued operator decision wins over settlement and its checklist presentation", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("room", "operator", "Original", "operator", "operator");
  await store.beginTurn("turn", "room");
  const close = store.decideTask(ref, 1, "done", "close", "Done");
  const settlement = store.settleTurn("turn", "room", { consumed: [], outbox: [], taskPresentation: { to: ROOM },
    taskOutcome: { ref, expectedRevision: 1, eventId: "turn", technical: { state: "open" }, plan: plan() } });
  await close; const result = await settlement;
  assert.deepEqual(result.outbox, []); assert.equal(store.coreTask(ref.id)!.plan, undefined);
  assert.equal(store.coreTask(ref.id)!.operatorStatus, "done");
});

test("current Dispatcher worker tools are fenced immediately by operator closure", async t => {
  const { store } = await storeFixture(t);
  const ref = await store.enrollTask("parent", "operator", "work", "operator", "operator");
  const child = await store.submit("parent", "worker", "work", "direct", 1, { taskId: "operator", original: "work", depth: 0, taskRef: ref });
  const claim = await store.claim(child.id);
  const bridge = new DispatcherRuntime({} as Harness, store);
  bridge.beforeTurn(`dispatch:${child.id}:${claim.token}`);
  await store.decideTask(ref, 1, "done", "close", "Stop pursuing this topic");
  assert.throws(() => bridge.guardTool(`dispatch:${child.id}:${claim.token}`, "write"), /Operator task/);
  assert.equal(store.list()[0].status, "running", "unknown in-flight effects remain recorded, never declared undone");
});

test("plan updates may omit settled todos and every rejection names the todo and rule", () => {
  const { book, ref, task } = fixture();
  const initial = plan().slice(0, 3);
  initial[0] = { ...initial[0], status: "done", outcome: "Decision found in memory/decision-1" };
  commitTaskOutcome(book, { ref, expectedRevision: 1, eventId: "first", technical: { state: "open" }, plan: initial }, 1100);
  // Omitting the settled todo keeps it unchanged at its position.
  const partial = [{ ...initial[1], status: "done" as const, outcome: "Skill read" }, initial[2]];
  commitTaskOutcome(book, { ref, expectedRevision: 2, eventId: "partial", technical: { state: "open" }, plan: partial }, 1200);
  assert.deepEqual(task.plan!.map(t => [t.id, t.status, t.outcome]), [
    ["todo-0", "done", "Decision found in memory/decision-1"], ["todo-1", "done", "Skill read"], ["todo-2", "open", undefined]]);
  // Resending settled todos unchanged stays valid (backward compatible).
  commitTaskOutcome(book, { ref, expectedRevision: 3, eventId: "full", technical: { state: "open" }, plan: structuredClone(task.plan!) }, 1300);
  const rejects = (eventId: string, next: TaskTodo[], pattern: RegExp) =>
    assert.throws(() => commitTaskOutcome(book, { ref, expectedRevision: 4, eventId, technical: { state: "open" }, plan: next }, 1400), pattern);
  const current = () => structuredClone(task.plan!);
  rejects("rewrite", current().map(t => t.id === "todo-0" ? { ...t, outcome: "Different wording" } : t),
    /Todo "todo-0" is already settled as done; its outcome cannot change/);
  rejects("reopen", current().map(t => t.id === "todo-1" ? { ...t, status: "open" as const, outcome: undefined } : t),
    /Todo "todo-1" is already settled as done; its status\/outcome cannot change \(settled todos cannot be reopened/);
  rejects("drop-open", current().filter(t => t.id !== "todo-2"), /Todo "todo-2" is missing: unfinished todos cannot be removed/);
  rejects("retitle", current().map(t => t.id === "todo-2" ? { ...t, title: "Other" } : t), /Todo "todo-2": unfinished todos keep their title/);
  rejects("no-outcome", current().map(t => t.id === "todo-2" ? { ...t, status: "done" as const } : t), /todo "todo-2" is done but has no outcome/);
  rejects("bad-source", current().map(t => t.id === "todo-2" ? { ...t, sourceId: "nope" } : t), /todo "todo-2" has sourceId "nope", which is not a source of this order/);
  rejects("duplicate", [...current(), current()[2]], /duplicate todo id "todo-2"/);
  assert.equal(task.revision, 4);
});

test("Jobs mode: propose-plan in a plain chat turn keeps the chat's own checklist (no stored order, no supervisor)", async t => {
  const { store } = await storeFixture(t);
  let tool: import("../src/plugins.js").PluginTool | undefined;
  const runtime = new FakeRuntime(() => "OK");
  const h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  await taskLifecyclePlugin(h, async () => { assert.fail("a chat checklist must not call the lifecycle supervisor"); }).activate({ registerCommand() {},
    registerTool(value: import("../src/plugins.js").PluginTool) { if (value.name === "plugin_tasks") tool = value; } } as any);
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const key = msg("").sessionKey;
  const session = await h.sessionFor(key) as import("./fakes.js").FakeSession;
  let hold = holdNextPrompt(session);
  try {
    await h.accept({ ...msg("Baue Phase 2 des News-Feeds", "owner"), id: "chat-1", operatorSurface: true });
    await hold.waitForStart();
    assert.equal(store.tasks().length, 0, "plain chat turn has no stored order");
    const saved = await tool!.execute({ action: "propose-plan", plan: [
      { id: "dedupe", title: "Dedupe ähnlicher Artikel", status: "running" },
      { id: "verify", title: "Tests grün", kind: "verification", status: "open" }] }, { sessionKey: key });
    assert.match(String(saved), /Chat plan saved: 2 todos, 2 unfinished/);
    await assert.rejects(() => tool!.execute({ action: "propose-plan", plan: [{ id: "dedupe", title: "x", status: "done" }] }, { sessionKey: key }), /needs|outcome/);
    await tool!.execute({ action: "propose-plan", plan: [{ id: "dedupe", title: "Dedupe ähnlicher Artikel", status: "done", outcome: "cli.mjs dedupe by URL+title" },
      { id: "verify", title: "Tests grün", kind: "verification", status: "running" }] }, { sessionKey: key });
    // Settled todos may be omitted (carried over) but never rewritten.
    await tool!.execute({ action: "propose-plan", plan: [{ id: "verify", title: "Tests grün", kind: "verification", status: "running" }] }, { sessionKey: key });
    await assert.rejects(() => tool!.execute({ action: "propose-plan", plan: [{ id: "dedupe", title: "Dedupe", status: "open" }] }, { sessionKey: key }), /already settled/);
    const shown = JSON.parse(String(await tool!.execute({ action: "show" }, { sessionKey: key })));
    assert.deepEqual(shown.chatPlan.map((todo: { id: string; status: string }) => [todo.id, todo.status]), [["dedupe", "done"], ["verify", "running"]]);
    assert.equal(store.tasks().length, 0);
  } finally { hold.release(); }
  await h.drained();
  // The next turn of the same chat sees the unfinished todos; a restart keeps the checklist.
  hold = holdNextPrompt(session);
  try {
    await h.accept({ ...msg("Weiter", "owner"), id: "chat-2", operatorSurface: true });
    await hold.waitForStart();
    assert.match(session.options.at(-1)?.instructions ?? "", /Chat plan, unfinished todos.*"verify"/);
    assert.doesNotMatch(session.options.at(-1)?.instructions ?? "", /"dedupe"/);
  } finally { hold.release(); }
  await h.drained();
  const restored = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true } });
  t.after(() => restored.stop(0));
  restored.restoreSessions(h.snapshotSessions());
  assert.deepEqual(restored.chatPlan(key)?.map(todo => todo.id), ["dedupe", "verify"]);
  await h.resetSession(key);
  assert.equal(h.chatPlan(key), undefined, "/new clears the chat checklist");
});
