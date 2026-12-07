import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installCommands, type CommandContext } from "../src/commands.js";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg, ROOM } from "./fakes.js";

async function fixture(t: import("node:test").TestContext, fail = false, topicLabeler?: () => Promise<string[]>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "steer-cmd-"));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const seen: string[] = [];
  const runtime = new FakeRuntime(async text => { seen.push(text); if (/Resume/.test(text)) { entered.resolve(); await release.promise; if (fail) throw Error("503 no healthy upstream"); } return "ok"; });
  const h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true }, busyMode: "queue", log: () => {}, topicLabeler,
    completionCheck: async () => ({ state: "waiting", reason: "x" }) });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {};
  t.after(async () => { await h.stop(0); await rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  installCommands({ harness: h, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
    personality: { current: undefined, available: async () => [], set: async () => {} }, admins: [], agent: "a", restart: async () => {} } as CommandContext);
  // An older, already answered order whose admitted continuation is running.
  const old = await store.enrollTask("mem:room1", "old", "What is the cause?", "old", "operator");
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "old", taskRef: old, original: "What is the cause?", state: "active", depth: 1,
    recoveryEnrollment: "current", next: "keep going", recoveryAdmission: { id: "c1", depth: 2, next: "keep going", original: "What is the cause?", operatorMark: store.operatorMark("mem:room1") },
    anchor: { id: "old", task: "What is the cause?", receivedAt: 1, replyTo: ROOM } }] }]);
  await h.tick(); await entered.promise;
  return { h, store, runtime, release, seen, channel };
}

test("steering a turn without an open order retains a separate operator mandate", async t => {
  const { h, store, runtime, release } = await fixture(t);
  const old = store.tasks()[0]!;
  await store.decideTask({ id: old.id, generation: old.generation }, old.revision, "close-old", "close", "done");
  try {
    await h.accept({ ...msg("/steer New mandate"), id: "steer-no-open-order" });
    const orders = store.tasks();
    assert.equal(orders.length, 2);
    assert.equal(orders.find(order => order.id === old.id)!.operatorStatus, "done");
    assert.ok(orders.some(order => order.id !== old.id && order.operatorStatus === "open" && order.sources.some(source => source.text === "New mandate")));
    assert.deepEqual(runtime.sessions.get("mem:room1")!.steered, ["New mandate"]);
  } finally { release.resolve(); }
});

test("/steer adds operator input to the running order without creating a second order", async t => {
  const { h, store, runtime, release } = await fixture(t);
  const markBefore = store.operatorMark("mem:room1");
  await h.accept({ ...msg("/steer Zusätzlicher Kontext"), id: "steer-context" });
  const orders = store.tasks();
  assert.equal(orders.length, 1, "steering must not create another order");
  assert.ok(orders[0]!.sources.some(source => source.text === "Zusätzlicher Kontext" && source.kind === "operator"), "input is durable in the running order");
  assert.notEqual(store.operatorMark("mem:room1"), markBefore, "operator watermark advanced");
  assert.deepEqual(runtime.sessions.get("mem:room1")!.steered, ["Zusätzlicher Kontext"]);
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
});

test("uncertain steering is held on the existing order without replay", async t => {
  const { h, store, runtime, release, seen } = await fixture(t);
  let calls = 0;
  runtime.sessions.get("mem:room1")!.steer = async () => { calls++; throw Error("steer unavailable"); };
  const input = { ...msg("/steer Fallback Kontext"), id: "fallback-context" };
  try {
    await h.accept(input);
    assert.equal(h.state("mem:room1").heldRecoveryInputs?.[0]?.text, "Fallback Kontext");
  } finally { release.resolve(); await h.drained(); }
  await h.accept({ ...input });
  await h.drained();
  assert.equal(calls, 1);
  assert.ok(!seen.some(text => text.includes("Fallback Kontext")), "uncertain input must not run in a new turn");
  assert.equal(h.state("mem:room1").heldRecoveryInputs?.[0]?.text, "Fallback Kontext");
  assert.equal(store.tasks().length, 1, "steering must not create another order");
  assert.ok(store.tasks()[0]!.sources.some(source => source.text === "Fallback Kontext"));
});

test("/steer is ledgered on the running order before it reaches the continuation", async t => {
  const { h, store, runtime, release } = await fixture(t);
  const markBefore = store.operatorMark("mem:room1");
  await h.accept({ ...msg("/steer Weiter"), id: "w1" });
  const order = store.tasks().find(task => task.original === "What is the cause?");
  assert.ok(order?.sources.some(source => source.text === "Weiter" && source.kind === "operator"));
  assert.equal(store.tasks().length, 1, "no duplicate order for the command wrapper");
  assert.notEqual(store.operatorMark("mem:room1"), markBefore, "operator watermark advanced");
  assert.deepEqual(runtime.sessions.get("mem:room1")!.steered, ["Weiter"], "delivered once into the running prompt");
  const s = h.sessions.get("mem:room1")!;
  assert.ok(s.steered?.some(item => item.text === "Weiter" && item.source === "channel"), "settlement sees the steered operator input");
  assert.ok(!h["tasks"](s).some((task: { original: string }) => task.original === "Weiter"), "no separate session task");
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
});

test("a steered /steer message survives a failed running turn in its existing order", async t => {
  const { h, store, release } = await fixture(t, true);
  await h.accept({ ...msg("/steer Weiter"), id: "w2" });
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
  const order = store.tasks().find(task => task.original === "What is the cause?");
  assert.equal(order?.operatorStatus, "open");
  assert.ok(order?.sources.some(source => source.text === "Weiter"));
  assert.equal(store.tasks().length, 1, "failure must not create another order");
});

test("/steer text is literal: a slash inside it is not executed as another command", async t => {
  const { h, store, runtime, release } = await fixture(t);
  await h.accept({ ...msg("/steer /stop"), id: "w3" });
  assert.deepEqual(runtime.sessions.get("mem:room1")!.steered, ["/stop"]);
  assert.ok(store.tasks().some(task => task.sources.some(source => source.text === "/stop")));
  assert.ok(!h.sessions.get("mem:room1")!.stopPending);
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
});

test("/steer text is never consumed as a budget command", async t => {
  const { h, store, release } = await fixture(t);
  await h.accept({ ...msg("/steer reset budget"), id: "w4" });
  assert.ok(store.tasks().some(task => task.sources.some(source => source.text === "reset budget")), "ledgered on the operator order");
  assert.ok(h.sessions.get("mem:room1")!.steered?.some(item => item.text === "reset budget"), "steered into the running prompt");
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
});

test("crash checkpoints during /steer preserve the instruction without unjournaled labeling", async t => {
  let h!: Harness; const checkpoints: Array<{ pending: string[]; seen: string[] }> = [];
  const snap = () => checkpoints.push({ pending: h.pendingInputs().map(input => input.id ?? ""), seen: h.seenIds() });
  let labeled = 0;
  const f = await fixture(t, false, async () => { labeled++; snap(); return ["x"]; }); h = f.h;
  h.onStateChange = async () => { snap(); };
  await h.accept({ ...msg("/steer Bitte jetzt den Test ausführen"), id: "w5" });
  assert.equal(labeled, 0, "steering does not invoke an unjournaled labeler");
  assert.ok(f.h.sessions.get("mem:room1")!.steered?.some(item => item.text === "Bitte jetzt den Test ausführen"), "the instruction reaches the running prompt");
  assert.ok(checkpoints.some(cp => cp.pending.includes("w5")), "the steered copy was persisted");
  for (const cp of checkpoints) assert.equal(cp.seen.includes("w5"), cp.pending.includes("w5"), `exactly one of copy/redelivery survives a crash: ${JSON.stringify(cp)}`);
  f.release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
});
