import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { taskLifecyclePlugin } from "../src/task-lifecycle-plugin.js";
import { taskLifecycleAuthorizer } from "../src/task-lifecycle-review.js";
import { FakeRuntime } from "./fakes.js";

async function fixture(t: import("node:test").TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "followup-liveness-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "executions.json");
  const store = new ExecutionStore(file); await store.load();
  const key = "conversation";
  const original = "Repair Steer/Follow-Up/Send when Idle and verify activation; do not touch unrelated agents";
  const ref = await store.enrollTask(key, "original", original, "original-input", "operator");
  const complaint = await store.enrollTask(key, "complaint", "FIX THE PREVIOUS PROBLEM!", "followup", "operator");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const retained = { id: "original", original, taskRef: ref, state: "blocked" as const, depth: 31,
    anchor: { id: "original-input", task: original, receivedAt: 1 }, recoveryEnrollment: "current" as const,
    termination: "productive_budget_exhausted" as const, repetition: { version: 1 as const, repetitions: 20, attempts: 31, evidence: [] },
    evidenceStalled: true, closureOnly: true, expiresAt: Date.now() + 600000 };
  h.restoreSessions([{ key, tasks: [retained] }]);
  const input = { id: "followup", source: "channel" as const, sessionKey: key, text: "FIX THE PREVIOUS PROBLEM!", taskId: "complaint", taskRef: complaint };
  h.state(key).current = input;
  return { h, store, key, ref, complaint, input, file };
}

test("reviewed operator follow-up reuses the original carrier, resets parent stall only and preserves child effects across reload", async t => {
  const f = await fixture(t);
  const child = await f.store.submit(f.key, "sdk-worker", "Repair original queue", "direct", 1,
    { taskId: "original", taskRef: f.ref, original: f.store.coreTask(f.ref.id)!.original, depth: 1 });
  const claimed = await f.store.claim(child.id);
  await f.store.intent(child.id, claimed.token!, "uncertain-effect", "unsafe");
  await f.store.fail(child.id, claimed.token!, "runtime-failure");
  const before = structuredClone(f.store.list().find(e => e.id === child.id));
  let tool: any;
  await taskLifecyclePlugin(f.h, taskLifecycleAuthorizer(() => f.h.state(f.key).current, () => true, async prompt => {
    const data = JSON.parse(prompt.split("\nDATA: ")[1]);
    assert.equal(data.proposal.task.original, f.store.coreTask(f.ref.id)!.original);
    assert.equal(data.input.text, f.input.text);
    return '{"allowed":true}';
  })).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  await tool.execute({ action: "clarify", id: f.ref.id }, { sessionKey: f.key });
  assert.equal(f.input.taskId, "original");
  assert.deepEqual(f.input.taskRef, f.ref);
  const tasks = f.h.snapshotSessions()[0].tasks!;
  assert.equal(tasks.length, 1, "no new carrier detached from original workers");
  assert.equal(tasks[0].repetition?.repetitions, 0);
  assert.equal(tasks[0].repetition?.attempts, 31);
  assert.equal(tasks[0].termination, undefined);
  assert.equal(tasks[0].evidenceStalled, undefined);
  assert.equal(tasks[0].depth, 31);
  assert.ok(tasks[0].expiresAt);
  assert.deepEqual(f.store.list().find(e => e.id === child.id), before, "no replay, resume, cancellation or effect waiver");
  assert.equal(f.store.coreTask(f.complaint.id)!.operatorStatus, "done");
  const reloaded = new ExecutionStore(f.file); await reloaded.load();
  assert.deepEqual(reloaded.list().find(e => e.id === child.id), JSON.parse(JSON.stringify(before)));
  assert.equal(reloaded.coreTask(f.ref.id)!.sources.at(-1)!.text, f.input.text);
  assert.equal(reloaded.coreTask(f.ref.id)!.operatorStatus, "open");
});

test("follow-up review sees only bounded same-conversation authenticated orders and rejects stale context", async t => {
  const f = await fixture(t);
  await f.store.enrollTask("foreign", "secret", "Unrelated other chat", "foreign", "operator");
  let tool: any, finish!: (value: boolean) => void;
  let received: any;
  await taskLifecyclePlugin(f.h, async (_key, proposal) => { received = proposal; return new Promise(resolve => { finish = resolve; }); }, () => true)
    .activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  const pending = tool.execute({ action: "clarify", id: f.ref.id }, { sessionKey: f.key });
  assert.equal(received.conversationOrders.length, 1);
  assert.equal(received.conversationOrders[0].id, f.complaint.id);
  assert.doesNotMatch(JSON.stringify(received.conversationOrders), /Unrelated other chat/);
  await f.store.decideTask(f.complaint, 1, "closed-meanwhile", "close", "stop");
  finish(true);
  await assert.rejects(pending, /changed during authorization/);
  assert.equal(f.input.taskId, "complaint");
});

test("review denial, genuine stop and expiry cannot be bypassed by clarification", async t => {
  for (const mode of ["denied", "stopped", "expired"] as const) {
    const f = await fixture(t);
    const retained = f.h.state(f.key).tasks![0];
    if (mode === "stopped") retained.state = "stopped";
    if (mode === "expired") retained.expiresAt = Date.now() - 1;
    let tool: any;
    await taskLifecyclePlugin(f.h, async () => mode !== "denied")
      .activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
    await assert.rejects(tool.execute({ action: "clarify", id: f.ref.id }, { sessionKey: f.key }),
      mode === "denied" ? /Proposal not supported/ : /stopped or expired/);
    assert.equal(f.input.taskId, "complaint");
    assert.equal(f.store.coreTask(f.ref.id)!.revision, 1);
    assert.equal(f.store.coreTask(f.complaint.id)!.operatorStatus, "open");
  }
});
