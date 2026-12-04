import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { validatePlanUpdate, type TaskTodo } from "../src/task-lifecycle.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

async function fixture(t: import("node:test").TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "settlement-plan-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json"), store = new ExecutionStore(file);
  await store.load();
  const ref = await store.enrollTask("mem:room1", "original", "Fix the owned deliverable", "operator", "operator");
  const plan: TaskTodo[] = [{ id: "work", title: "Implement fix", kind: "work", status: "done", sourceId: "operator", outcome: "Implemented and tested" }];
  await store.beginTurn("initial", "mem:room1");
  await store.settleTurn("initial", "mem:room1", { outbox: [], consumed: [], taskOutcome: { ref, expectedRevision: 1, eventId: "initial", technical: { state: "open" }, plan } });
  return { file, store, ref, plan };
}

test("settled todos compare fields, not JSON property insertion order", async t => {
  const { store, ref, plan } = await fixture(t);
  const item = plan[0];
  const reordered: TaskTodo = { outcome: item.outcome, sourceId: item.sourceId, status: item.status, kind: item.kind, title: item.title, id: item.id };
  assert.notEqual(JSON.stringify(item), JSON.stringify(reordered));
  validatePlanUpdate(store.coreTask(ref.id)!, [reordered]);
});

test("invalid advisory plan cannot prevent finished turn settlement, lose reply or replay effects after reload", async t => {
  const { store, file, ref, plan } = await fixture(t);
  await store.beginTurn("finished", "mem:room1");
  const rejected = [{ ...plan[0], status: "open" as const }];
  const result = await store.settleTurn("finished", "mem:room1", {
    outbox: [{ id: "reply", sessionKey: "mem:room1", to: { channel: "mem", target: "room1" }, text: "Actual finished result" }], consumed: [],
    taskOutcome: { ref, expectedRevision: 2, eventId: "finished", technical: { state: "open", evidence: "Actual result" }, plan: rejected },
  });
  assert.deepEqual(result.rejectedTaskPlan?.plan, rejected);
  assert.match(result.rejectedTaskPlan!.reason, /settled todos/);
  assert.deepEqual(store.coreTask(ref.id)!.plan, plan);
  assert.equal(store.coreTask(ref.id)!.technical.state, "blocked");
  assert.equal(result.continuation?.state, "blocked");
  assert.equal(result.outbox[0].text, "Actual finished result");
  const restored = new ExecutionStore(file); await restored.load();
  assert.equal(restored.turn("finished", "mem:room1")!.state, "settled");
  let calls = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { calls++; return "must not run"; }), executionStore: restored });
  h.onStateChange = async () => {}; const channel = new MemoryChannel(); h.addChannel(channel); t.after(() => h.stop(0));
  await h.submit({ ...msg("retained original"), id: "original", taskId: "original", executionTurnId: "finished", taskRef: ref });
  await h.drained(); await h.tick(); await h.drained();
  assert.equal(calls, 0); assert.equal(channel.sent.filter(s => s.text === "Actual finished result").length, 1);
});

test("rejected additional work cannot become completed and rejection survives turn acknowledgement", async t => {
  const { store, file, ref, plan } = await fixture(t);
  await store.beginTurn("invalid-completion", "mem:room1");
  const invalid = [{ ...plan[0], title: "Rewrite completed history" }, { id: "extra", title: "Still unfinished", kind: "work" as const, sourceId: "operator", status: "open" as const }];
  const result = await store.settleTurn("invalid-completion", "mem:room1", { outbox: [], consumed: [], continuation: { state: "completed" },
    taskOutcome: { ref, expectedRevision: 2, eventId: "invalid-completion", technical: { state: "completed" }, plan: invalid } });
  assert.equal(result.continuation?.state, "blocked");
  assert.equal(store.coreTask(ref.id)!.technical.state, "blocked");
  await store.acknowledgeTurn("invalid-completion", "mem:room1");
  const reload = new ExecutionStore(file); await reload.load();
  assert.equal(reload.turn("invalid-completion", "mem:room1"), undefined);
  assert.deepEqual(reload.coreTask(ref.id)!.rejectedPlan?.plan, invalid);
  assert.equal(reload.coreTask(ref.id)!.technical.state, "blocked");
});

test("a plan that would invalidate settled todos is rejected inside the tool, before settlement", async t => {
  const { store, ref, plan } = await fixture(t); let h!: Harness, rejected = false;
  h = new Harness({ runtime: new FakeRuntime(() => {
    assert.throws(() => h.proposeTaskPlan("mem:room1", [{ ...plan[0], status: "open" }]), /settled todos/);
    rejected = true; return "Result retained";
  }), executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; h.addChannel(new MemoryChannel()); t.after(() => h.stop(0));
  h.restoreSessions([{ key: "mem:room1", tasks: [{ id: "original", taskRef: ref, original: "Fix the owned deliverable", state: "active", depth: 0, recoveryEnrollment: "current" }] }]);
  await h.submit({ ...msg("continue"), id: "original", taskId: "original", taskRef: ref }); await h.drained();
  assert.equal(rejected, true); assert.equal(h.sessions.get("mem:room1")!.queue.length, 0);
});
