import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, ROOM } from "./fakes.js";

const QUESTION = "Bitte bestätigen, welches Zielsystem gemeint ist.";

// An order paused for the operator is re-armed by the operator's next message. When that message reaches the ledger
// but not the re-arm (it took a path around it), the order must not stay paused forever: the host re-arms it itself,
// once per such input, never for input older than the pause, never without a ledger.
async function setup(t: import("node:test").TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "lost-input-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  let now = 1_000_000; const counter = { calls: 0 };
  const h = new Harness({ runtime: new FakeRuntime(() => "Ok."), executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async (_input, _reply, _signal, diagnostic) => { counter.calls++; diagnostic?.("inconclusive", { cause: "uncertain", reason: QUESTION }); return undefined; } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "Zielsystem neu starten", "order-src", "operator", store.reserveSourceSeq());
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "Zielsystem neu starten", state: "active", depth: 1,
    recoveryEnrollment: "current", lastReply: "Notiert.", anchor: { id: "order", task: "Zielsystem neu starten", receivedAt: 1, replyTo: ROOM } }] }]);
  const task = () => h["tasks"](h.sessions.get("mem:room1")!).find((item: { id: string }) => item.id === "order");
  const ticks = async (n: number) => { for (let i = 0; i < n; i++) { now += 3_700_000; await h.tick(); await h.drained(); } };
  await ticks(12);
  assert.equal(task().state, "blocked", "paused for the operator"); assert.equal(task().evidenceStalled, true);
  return { h, store, task, ticks, counter };
}

test("operator input that reached the ledger but not the paused order re-arms it once, by the host", async t => {
  const { store, task, ticks, counter } = await setup(t);
  const before = counter.calls;
  await ticks(4);
  assert.equal(counter.calls, before, "no input: stays paused, no reminders");
  // The operator's answer is ledgered as its own order in the same chat, but the paused order never saw it.
  await store.enrollTask("mem:room1", "answer", "Das Zielsystem ist val-s-01.", "answer-src", "operator", store.reserveSourceSeq());
  await ticks(3);
  assert.ok(counter.calls > before, "the host re-armed one reassessment that sees the answer");
  const after = counter.calls;
  await ticks(6);
  assert.equal(task().state, "blocked", "the reassessment may pause it again (same open question)");
  assert.equal(counter.calls, after, "but only once per input: no loop");
});

test("a pause recorded before the marker existed is re-armed only by input after it, never by older input", async t => {
  const { h, task, ticks, counter, store } = await setup(t);
  // Pre-upgrade checkpoint: paused, without the marker. Older operator input already exists in the ledger.
  await store.enrollTask("mem:room1", "old", "frühere Nachricht", "old-src", "operator", store.reserveSourceSeq());
  delete task().evidenceStalledSeq;
  const before = counter.calls;
  await ticks(4);
  assert.equal(counter.calls, before, "older input does not re-arm a legacy pause");
  assert.equal(typeof task().evidenceStalledSeq, "number", "the legacy pause records the current watermark");
  await store.enrollTask("mem:room1", "new", "neue Antwort", "new-src", "operator", store.reserveSourceSeq());
  await ticks(3);
  assert.ok(counter.calls > before, "newer input re-arms it");
  assert.ok(h);
});

// The host re-arm is exactly the delivered-message re-arm: same independent reassessment, same verdict handling.
async function continueCase(t: import("node:test").TestContext, deliver: boolean) {
  const home = await mkdtemp(path.join(os.tmpdir(), "lost-input-continue-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  let now = 1_000_000, answered = false, admitted = false;
  const h = new Harness({ runtime: new FakeRuntime(() => "Ok."), executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async (input, _reply, _signal, diagnostic) => {
      if (answered && input.source !== "channel") {
        if (admitted) return { state: 'completed' }; // one authorized step, not an endless fake retry loop
        admitted = true;
        return { state: "continue", next: "Zielsystem val-s-01 neu starten" };
      }
      diagnostic?.("inconclusive", { cause: "uncertain", reason: QUESTION }); return undefined;
    } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "Zielsystem neu starten", "order-src", "operator", store.reserveSourceSeq());
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "Zielsystem neu starten", state: "active", depth: 1,
    recoveryEnrollment: "current", lastReply: "Notiert.", anchor: { id: "order", task: "Zielsystem neu starten", receivedAt: 1, replyTo: ROOM } }] }]);
  const task = () => h["tasks"](h.sessions.get("mem:room1")!).find((item: { id: string }) => item.id === "order");
  for (let i = 0; i < 12; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.equal(task().evidenceStalled, true);
  answered = true;
  if (deliver) { const { msg } = await import("./fakes.js"); await h.submit({ ...msg("Das Zielsystem ist val-s-01."), id: "answer" }); await h.drained(); }
  else await store.enrollTask("mem:room1", "answer", "Das Zielsystem ist val-s-01.", "answer-src", "operator", store.reserveSourceSeq());
  for (let i = 0; i < 3; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  const t2 = task();
  return { stalled: t2?.evidenceStalled === true, verdict: t2?.supervisorDecision?.verdict, next: t2?.next };
}

test("an independent continue verdict after the host re-arm is handled exactly as after the delivered answer", async t => {
  const delivered = await continueCase(t, true), lost = await continueCase(t, false);
  assert.equal(delivered.stalled, false); assert.equal(lost.stalled, false, "the lost answer no longer leaves the order paused");
  assert.equal(delivered.verdict, "completed", "the delivered answer lets the assessor admit and settle the authorized step");
  assert.deepEqual(lost, delivered, "same reassessment outcome as if the message had been delivered");
});
