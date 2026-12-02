import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, ROOM } from "./fakes.js";

// Live (Randy, 2026-12-02): an open order whose work was done kept being resumed every ~30 s; each turn found nothing
// to do, recorded "completed" and answered NO_REPLY, the independent assessor still said "continue". 36 identical turns
// until the operator stopped it. Silent no-work turns of one order must stop after the one admitted recheck, also when
// read-only reassessments run between them.
async function run(t: import("node:test").TestContext, turnAssessment: "continue" | "deferred" | "mixed") {
  const home = await mkdtemp(path.join(os.tmpdir(), "silent-order-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  let now = 1_000_000, turns = 0, turnChecks = 0, h!: Harness;
  const runtime = new FakeRuntime(() => { turns++; h.planContinuation("mem:room1", { state: "completed" }); return "NO_REPLY"; });
  const next = "Reconcile the current report with the existing mandate and host evidence";
  h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async input => {
      // "deferred": the turn's own assessment yields no verdict (e.g. other input was queued); only the read-only
      // retained-task reassessment runs and keeps saying continue.
      // "mixed": the first turn's own assessment yields no verdict, later ones say continue.
      if (input.source !== "heartbeat" && (turnAssessment === "deferred" || turnAssessment === "mixed" && ++turnChecks === 1)) throw Error("no verdict this time");
      return { state: "continue", next };
    } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "JA? DANN TESTE ES?!", "order-src", "operator", store.reserveSourceSeq());
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "JA? DANN TESTE ES?!", state: "active", depth: 1,
    recoveryEnrollment: "current", lastReply: "Test erfolgreich: 29 × 31 = 899.", anchor: { id: "order", task: "JA? DANN TESTE ES?!", receivedAt: 1, replyTo: ROOM } }] }]);
  for (let i = 0; i < 40; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  const task = h["tasks"](h.sessions.get("mem:room1")!).find((item: { id: string }) => item.id === "order");
  return { turns, task, channel, queued: h.sessions.get("mem:room1")!.queue.length };
}

// Live (Randy, 2026-12-02): an open order whose work was done kept being resumed every ~30 s; each turn found nothing
// to do, recorded "completed" and answered NO_REPLY, the independent assessor still said "continue". 36 identical turns
// until the operator stopped it. Silent no-work turns of one order stop after the one admitted recheck, whichever
// assessment path admitted them, and the operator is asked once.
for (const mode of ["continue", "deferred", "mixed"] as const) test(`silent no-work turns of an open order are bounded (turn assessment: ${mode})`, async t => {
  const { turns, task, channel, queued } = await run(t, mode);
  assert.ok(turns <= 3, `silent no-work turns are bounded (got ${turns})`);
  assert.equal(task.state, "blocked");
  assert.equal(task.closureOnly, true, "paused read-only for the operator's answer, no further turn queued");
  assert.equal(queued, 0);
  assert.doesNotMatch(channel.sent.map(m => m.text).join("\n"), /NO_REPLY/);
});

test("a turn with real work in between resets the count: productive work is never cut off", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "silent-order-work-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  let now = 1_000_000, turns = 0, h!: Harness;
  const runtime = new FakeRuntime(() => {
    turns++;
    if (turns % 2 === 0) { // every second turn does real, new work
      const event = runtime.sessions.get("mem:room1")!.options.at(-1)!.onEvent;
      event?.({ type: "tool", phase: "start", name: "edit", callId: `c${turns}`, fingerprint: `f${turns}` });
      event?.({ type: "tool", phase: "end", name: "edit", callId: `c${turns}`, fingerprint: `r${turns}`, detail: `changed ${turns}` });
    }
    h.planContinuation("mem:room1", { state: "continue", next: "Next part" });
    return "NO_REPLY";
  });
  h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async () => turns >= 8 ? { state: "completed" } : { state: "continue", next: "Next part" } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "Baue die Teile", "order-src", "operator", store.reserveSourceSeq());
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "Baue die Teile", state: "active", depth: 1,
    recoveryEnrollment: "current", next: "Next part", anchor: { id: "order", task: "Baue die Teile", receivedAt: 1, replyTo: ROOM } }] }]);
  for (let i = 0; i < 20; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.ok(turns >= 8, `alternating silent/productive turns keep going until done (got ${turns})`);
});
