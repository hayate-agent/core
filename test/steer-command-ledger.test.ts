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

test("/steer from a chat is ledgered as its own operator order before it reaches the running continuation", async t => {
  const { h, store, runtime, release } = await fixture(t);
  const markBefore = store.operatorMark("mem:room1");
  await h.accept({ ...msg("/steer Weiter"), id: "w1" });
  const order = store.tasks().find(task => task.original === "Weiter");
  assert.ok(order, "the steered message is its own order");
  assert.equal(order!.sources[0]!.kind, "operator");
  assert.equal(store.tasks().filter(task => /Weiter/.test(task.original)).length, 1, "exactly one order, no duplicate for the command wrapper");
  assert.notEqual(store.operatorMark("mem:room1"), markBefore, "operator watermark advanced");
  assert.deepEqual(runtime.sessions.get("mem:room1")!.steered, ["Weiter"], "delivered once into the running prompt");
  const s = h.sessions.get("mem:room1")!;
  assert.ok(s.steered?.some(item => item.text === "Weiter" && item.source === "channel"), "settlement sees the steered operator input");
  assert.ok(h["tasks"](s).some((task: { original: string; taskRef?: unknown }) => task.original === "Weiter" && task.taskRef), "session task bound to the order");
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
});

test("a steered /steer message survives a failed running turn as an open, visible order", async t => {
  const { h, store, release } = await fixture(t, true);
  await h.accept({ ...msg("/steer Weiter"), id: "w2" });
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
  const order = store.tasks().find(task => task.original === "Weiter");
  assert.equal(order?.operatorStatus, "open", "the operator's order stays open and visible after the failed turn");
  const s = h.sessions.get("mem:room1")!;
  assert.ok(h["tasks"](s).some((task: { original: string; state: string }) => task.original === "Weiter" && task.state !== "done"), "session task still pending");
});

test("/steer text is literal: a slash inside it is not executed as another command", async t => {
  const { h, store, runtime, release } = await fixture(t);
  await h.accept({ ...msg("/steer /stop"), id: "w3" });
  assert.deepEqual(runtime.sessions.get("mem:room1")!.steered, ["/stop"]);
  assert.ok(store.tasks().some(task => task.original === "/stop"));
  assert.ok(!h.sessions.get("mem:room1")!.stopPending);
  release.resolve(); await Promise.race([h.drained(), new Promise(r => setTimeout(r, 1500))]);
});

test("/steer text is never consumed as a budget command", async t => {
  const { h, store, release } = await fixture(t);
  await h.accept({ ...msg("/steer reset budget"), id: "w4" });
  assert.ok(store.tasks().some(task => task.original === "reset budget"), "ledgered as an operator order");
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
