import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg, ROOM } from "./fakes.js";
import type { Inbound } from "../src/types.js";

async function store(t: import("node:test").TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "later-result-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const s = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await s.load();
  return s;
}

test("the assessor of an older order sees the settled results of later orders of the same conversation", async t => {
  const executionStore = await store(t);
  const seen: Inbound[] = [];
  let now = 1_000_000;
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async input => { seen.push(structuredClone(input)); return { state: "completed" }; } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const older = await executionStore.enrollTask("mem:room1", "older", "STA neu starten, heute nach 18 Uhr", "older", "operator");
  const later = await executionStore.enrollTask("mem:room1", "later", "MACHEN!", "later", "operator");
  const pending = await executionStore.enrollTask("mem:room1", "pending", "Und PROD?", "pending", "operator");
  const unrelated = await executionStore.enrollTask("mem:other", "x", "Other room", "x", "operator");
  const anchor = (id: string, task: string) => ({ id, task, receivedAt: 1, replyTo: ROOM });
  h.restoreSessions([
    { key: "mem:room1", replyTo: ROOM, tasks: [
      { id: "older", taskRef: older, original: "STA neu starten, heute nach 18 Uhr", state: "active", depth: 1, recoveryEnrollment: "current",
        lastReply: "Notiert: STA nach 18 Uhr.", anchor: anchor("older", "STA neu starten, heute nach 18 Uhr") },
      { id: "later", taskRef: later, original: "MACHEN!", state: "completed", depth: 0, recoveryEnrollment: "current",
        lastReply: "STA ist wieder in Betrieb. Release-117 ist auf STA ausgerollt und verarbeitet wieder Mails.", anchor: anchor("later", "MACHEN!") },
      { id: "pending", taskRef: pending, original: "Und PROD?", state: "blocked", depth: 0, recoveryEnrollment: "current",
        lastReply: "INTERMEDIATE claim of an unsettled order", anchor: anchor("pending", "Und PROD?") }] },
    { key: "mem:other", replyTo: ROOM, tasks: [{ id: "x", taskRef: unrelated, original: "Other room", state: "completed", depth: 0, recoveryEnrollment: "current",
      lastReply: "SECRET other conversation", anchor: anchor("x", "Other room") }] }]);
  for (let i = 0; i < 3 && !seen.some(input => input.taskId === "older"); i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  const assessed = seen.find(input => input.taskId === "older");
  assert.ok(assessed, "the older order is reassessed");
  const results = assessed!.completionContext?.retained?.laterResultsSameConversation ?? [];
  assert.deepEqual(results.map(r => r.text), ["STA ist wieder in Betrieb. Release-117 ist auf STA ausgerollt und verarbeitet wieder Mails."]);
  assert.doesNotMatch(JSON.stringify(assessed!.completionContext), /SECRET other conversation/, "never results from another conversation");
  assert.doesNotMatch(JSON.stringify(results), /INTERMEDIATE/, "never an unsettled sibling's intermediate reply");
  assert.equal(executionStore.taskIsOpen(older), false, "evidenced older order is closed");
});

for (const legacy of [false, true]) test(`an earlier order's result is not offered as evidence for a later order (unsequenced=${legacy})`, async t => {
  const executionStore = await store(t);
  const seen: Inbound[] = [];
  let now = 1_000_000;
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async input => { seen.push(structuredClone(input)); return undefined; } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const earlier = await executionStore.enrollTask("mem:room1", "earlier", "Deploy STA", "earlier", "operator");
  const current = await executionStore.enrollTask("mem:room1", "current", "Deploy PROD", "current", "operator");
  if (legacy) {
    // Pre-upgrade sources without an ingress sequence and identical timestamps: ambiguous order.
    for (const order of (executionStore as unknown as { data: { taskBook: { tasks: Array<{ lastOperatorAt: number; sources: Array<{ seq?: number }> }> } } }).data.taskBook.tasks) {
      order.lastOperatorAt = 5000; for (const source of order.sources) delete source.seq;
    }
  }
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [
    { id: "earlier", taskRef: earlier, original: "Deploy STA", state: "completed", depth: 0, recoveryEnrollment: "current",
      lastReply: "STA deployed.", anchor: { id: "earlier", task: "Deploy STA", receivedAt: 1, replyTo: ROOM } },
    { id: "current", taskRef: current, original: "Deploy PROD", state: "active", depth: 1, recoveryEnrollment: "current",
      lastReply: "Planned.", anchor: { id: "current", task: "Deploy PROD", receivedAt: 1, replyTo: ROOM } }] }]);
  for (let i = 0; i < 3 && !seen.length; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.ok(seen.length);
  assert.equal(seen[0]!.completionContext?.retained?.laterResultsSameConversation, undefined);
});

test("a silently exhausted completion recheck of an open order asks the operator once instead of a silent stall", async t => {
  const executionStore = await store(t);
  let turns = 0, h!: Harness;
  const runtime = new FakeRuntime(() => { turns++; h.planContinuation("mem:room1", { state: "completed" }); return "NO_REPLY"; });
  h = new Harness({ runtime, tickMs: 60000, executionStore, taskLifecycle: { enabled: true },
    completionCheck: async () => ({ state: "continue", next: "Inspect the PROD worker log once more" }) });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(1000));
  await h.submit({ ...msg("Verify PROD mail worker"), id: "op" }); await h.drained();
  const task = h.state("mem:room1").task!;
  assert.equal(turns, 2, "bounded: one recheck only");
  assert.equal(task.state, "blocked", "never ratified as completed");
  assert.equal(task.supervisorDecision?.silentCompletionRecheck, "exhausted");
  assert.equal(channel.sent.length, 1, JSON.stringify(channel.texts()));
  assert.match(channel.sent[0]!.text, /❓/);
  assert.match(channel.sent[0]!.text, new RegExp(`/orders done ${task.taskRef!.id}`));
  assert.doesNotMatch(channel.sent[0]!.text, /could not make progress/i);
  assert.equal(task.evidenceStalled, true, "the next operator message re-arms one reassessment");
  assert.ok(executionStore.taskIsOpen(task.taskRef!), "order stays open until the operator or evidence closes it");
  assert.equal(task.closureOnly, true, "fenced read-only before pausing");
  const restored = new Harness({ runtime, tickMs: 60000, executionStore, taskLifecycle: { enabled: true },
    completionCheck: async () => { throw Error("paused question must not recover automatically"); } });
  const again = new MemoryChannel(); restored.addChannel(again); restored.onStateChange = async () => {};
  try {
    restored.restoreSessions(structuredClone(h.snapshotSessions()));
    await restored.recoverTasks(); await restored.tick(); await restored.drained();
    assert.equal(turns, 2, "no work after restart while unanswered");
    assert.equal(again.sent.length, 0, "no second notice after restart");
  } finally { await restored.stop(1000); }
});

for (const verdict of ["completed", "continue"] as const) test(`a pre-fix silent stall gets one read-only closure reassessment (${verdict})`, async t => {
  const executionStore = await store(t);
  let turns = 0, now = 1_000_000;
  const seen: Inbound[] = [];
  const h = new Harness({ runtime: new FakeRuntime(() => { turns++; return "work"; }), executionStore, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async input => { seen.push(structuredClone(input)); return verdict === "completed" ? { state: "completed" } : { state: "continue", next: "Inspect the PROD log again" }; } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const older = await executionStore.enrollTask("mem:room1", "older", "MACHEN!", "older", "operator");
  const later = await executionStore.enrollTask("mem:room1", "later", "Nicht geprüft: PROD-Log", "later", "operator");
  const anchor = (id: string, task: string) => ({ id, task, receivedAt: 1, replyTo: ROOM });
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [
    { id: "older", taskRef: older, original: "MACHEN!", state: "blocked", depth: 4, recoveryEnrollment: "current", explicitBlocked: false,
      termination: "productive_budget_exhausted", budgetAttentionId: "task-budget:x", next: "Inspect the PROD log",
      repetition: { version: 1, repetitions: 20, attempts: 0, evidence: [] },
      supervisorDecision: { proposal: "completed", verdict: "blocked", silentCompletionRecheck: "exhausted" },
      completionObservations: [{ id: "task:older:prior", role: "assistant", text: "Release-117 ist auf PROD ausgerollt.", source: "archive" },
        { id: "foreign", role: "assistant", text: "FOREIGN sibling reply of unproven ownership", source: "archive" },
        { id: "r2", role: "assistant", text: "NO_REPLY", source: "archive" }],
      anchor: anchor("older", "MACHEN!") },
    { id: "later", taskRef: later, original: "Nicht geprüft: PROD-Log", state: "completed", depth: 0, recoveryEnrollment: "current",
      lastReply: "PROD verarbeitet wieder Mails (20:24:57 processed email).", anchor: anchor("later", "Nicht geprüft: PROD-Log") }] }] as never);
  await h.recoverTasks();
  for (let i = 0; i < 12; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  const task = h["tasks"](h.sessions.get("mem:room1")!).find((item: { id: string }) => item.id === "older")!;
  assert.equal(turns, 0, "closure reassessment is read-only: never a work turn");
  assert.ok(seen.length >= 1);
  assert.match(JSON.stringify(seen[0]!.completionContext?.retained?.laterResultsSameConversation), /processed email/);
  assert.equal(seen[0]!.completionContext?.retained?.priorReply, "Release-117 ist auf PROD ausgerollt.", "only the order's own provable result is restored");
  if (verdict === "completed") {
    assert.equal(executionStore.taskIsOpen(older), false, "evidenced order closes");
    assert.equal(task.state, "completed");
  } else {
    assert.ok(executionStore.taskIsOpen(older));
    assert.equal(task.state, "blocked");
    assert.ok(seen.length <= 3, `bounded (${seen.length})`);
    assert.equal(channel.sent.filter(m => m.text.includes("/orders done")).length, 1, JSON.stringify(channel.texts()));
  }
  const reassessments = seen.length;
  await h.recoverTasks(); for (let i = 0; i < 3; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.equal(seen.length, reassessments, "once per order generation");
});

test("the operator's answer to a silent-exhaustion question re-arms a read-only reassessment; continue never restarts work", async t => {
  const executionStore = await store(t);
  let checks = 0, now = 1_000_000, h!: Harness;
  const work: string[] = [];
  const runtime = new FakeRuntime(text => {
    if (!text.includes("Nein, das Log fehlt noch.")) work.push(text);
    if (text.includes("Verify PROD mail worker")) { h.planContinuation("mem:room1", { state: "completed" }); return "NO_REPLY"; }
    return "Answer handled as its own order.";
  });
  h = new Harness({ runtime, tickMs: 60000, executionStore, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async input => { checks++; return input.text.includes("Nein, das Log fehlt noch.")
      ? { state: "completed" } : { state: "continue", next: "Inspect the PROD worker log once more" }; } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(1000));
  await h.submit({ ...msg("Verify PROD mail worker"), id: "op" }); await h.drained();
  const task = h["tasks"](h.sessions.get("mem:room1")!).find((item: { original: string }) => item.original === "Verify PROD mail worker")!;
  assert.equal(task.evidenceStalled, true);
  const workBefore = work.length;
  await h.submit({ ...msg("Nein, das Log fehlt noch."), id: "answer" }); await h.drained();
  const checksAfterAnswer = checks;
  for (let i = 0; i < 6; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.ok(checks > checksAfterAnswer, "the answer re-armed a reassessment of the paused order");
  assert.equal(work.length, workBefore, "a continue verdict never restarts work on the paused order");
  assert.equal(task.state, "blocked");
  assert.equal(channel.sent.filter(m => m.text.includes("/orders done")).length, 1, "no second question");
});
