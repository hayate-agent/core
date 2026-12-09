import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CommandContext, installCommands } from "../src/commands.js";
import { ExecutionStore } from "../src/execution.js";
import { executionControlRequest } from "../src/execution-control.js";
import { Harness, type DurableTask } from "../src/harness.js";
import { PluginHost } from "../src/plugins.js";
import { taskLifecyclePlugin } from "../src/task-lifecycle-plugin.js";
import type { Address, Channel, Inbound } from "../src/types.js";
import { FakeRuntime } from "./fakes.js";

class NamedChannel implements Channel {
  sent: Array<{ to: Address; text: string; meta?: import("../src/types.js").SendMeta }> = [];
  deliver?: (input: Inbound) => Promise<void>;
  constructor(readonly name: string, readonly operatorSender?: string) {}
  async start(deliver: (input: Inbound) => Promise<void>) { this.deliver = deliver; }
  async send(to: Address, text: string, meta?: import("../src/types.js").SendMeta) { this.sent.push({ to, text, meta }); }
  async stop() {}
}
const key = "webui:c1";

async function fixture(t: import("node:test").TestContext, patch: Partial<DurableTask> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orders-ctl-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  const ref = await store.enrollTask(key, "t1", "JA? DANN TESTE ES?!", "t1", "operator");
  const prompts: string[] = []; let checks = 0;
  const runtime = new FakeRuntime(text => { prompts.push(text); return "done"; });
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", log: () => {}, executionStore: store, taskLifecycle: { enabled: true },
    completionCheck: async () => { checks++; return { state: "continue", next: "run the end-to-end test", reason: "not tested yet" }; } });
  harness.onStateChange = async () => {};
  // A stalled order: closure-only after the single evidence question, repetition hold, no admission.
  harness.restoreSessions([{ key, replyTo: { channel: "webui", target: "c1" }, tasks: [{ id: "t1", taskRef: ref, original: "JA? DANN TESTE ES?!", state: "blocked", depth: 4,
    recoveryEnrollment: "current", next: "Reconcile the current report", closureOnly: true, explicitBlocked: false, evidenceStalled: true, evidenceQuestion: 1, evidenceAsked: true,
    repetition: { version: 1, repetitions: 4, attempts: 5, evidence: [] }, anchor: { id: "t1", task: "JA? DANN TESTE ES?!", receivedAt: 1 }, ...patch }] }]);
  const webui = new NamedChannel("webui", "webui:local"); harness.addChannel(webui);
  const plugins = new PluginHost(); await plugins.load([], { agent: "test", home: dir, cwd: dir }, [], [], [taskLifecyclePlugin(harness, async () => true)]);
  installCommands({ harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
    admins: [], agent: "agent", restart: async () => {}, openAdmin: false, pluginCommands: plugins.commands } as CommandContext);
  await harness.start(); t.after(() => harness.stop(1000));
  let n = 0;
  const send = async (text: string) => {
    webui.sent.length = 0;
    await webui.deliver!({ source: "channel", sessionKey: key, sender: "webui:local", text, id: `$c${n++}`, replyTo: { channel: "webui", target: "c1" } });
    await harness.drained(); return webui.sent.map(m => m.text).join("\n");
  };
  const task = () => harness.taskBudgetStatus(key, "t1").task;
  return { harness, store, ref, send, task, prompts, checks: () => checks, webui };
}

test("/orders shows a stalled order's runtime state and /orders start resumes it through a fresh independent check", async t => {
  const f = await fixture(t);
  await f.harness.tick(); await f.harness.drained();
  assert.equal(f.prompts.length, 0, "a stalled order does not run by itself");
  assert.match(await f.send("/orders"), new RegExp(`${f.ref.id} · open · angehalten \\(Rückfrage offen\\) – /orders start`));
  assert.match(await f.send(`/orders start ${f.ref.id}`), /Gestartet/);
  await f.harness.tick(); await f.harness.drained();
  assert.ok(f.checks() > 0, "the independent assessment decides the next step");
  assert.ok(f.prompts.some(p => p.includes("JA? DANN TESTE ES?!") && p.includes("run the end-to-end test")), JSON.stringify(f.prompts));
  assert.equal(f.task().operatorControl?.[0]?.action, "start");
  assert.equal(f.store.coreTask(f.ref.id)!.operatorStatus, "open", "start never closes or reopens the order itself");
});

test("/orders stop ends an order's work but keeps it open; start continues it again", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  assert.match(await f.send(`/orders stop ${f.ref.id}`), /Gestoppt/);
  assert.equal(f.task().state, "stopped");
  await f.harness.tick(); await f.harness.drained();
  assert.equal(f.prompts.length, 0, "a stopped order does no work");
  assert.match(await f.send("/orders"), / · gestoppt · /);
  assert.equal(f.store.coreTask(f.ref.id)!.operatorStatus, "open");
  assert.match(await f.send(`/orders start ${f.ref.id}`), /Gestartet/);
  await f.harness.tick(); await f.harness.drained();
  assert.ok(f.prompts.length > 0, "started again");
});

test("start refuses closed orders and is idempotent per request; host control uses the same path", async t => {
  const f = await fixture(t);
  const control = { runtime: (o: string) => f.harness.orderRuntime(o), control: (o: string, a: "start" | "stop", r: string, actor: string) => f.harness.operatorOrderControl(o, a, r, actor) };
  assert.deepEqual(await executionControlRequest(undefined, { op: "order-status", order: f.ref.id }, undefined, undefined, undefined, undefined, control),
    { order: f.ref.id, runtime: "angehalten (Rückfrage offen) – /orders start" });
  const first = await executionControlRequest(undefined, { op: "order-start", order: f.ref.id, requestId: "r1" }, undefined, undefined, undefined, undefined, control) as { result: string };
  assert.match(first.result, /Gestartet/);
  const again = await executionControlRequest(undefined, { op: "order-start", order: f.ref.id, requestId: "r1" }, undefined, undefined, undefined, undefined, control) as { result: string };
  assert.match(again.result, /Bereits ausgeführt/);
  await assert.rejects(executionControlRequest(undefined, { op: "order-start", order: f.ref.id, requestId: "r1", extra: 1 }, undefined, undefined, undefined, undefined, control));
  await f.harness.drained();
  await f.harness.operatorTaskDecision(f.ref.id, "close", "close-1", "erledigt", key);
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "start", "r2", "op"), /reopen/);
  await assert.rejects(f.harness.operatorOrderControl("unknown", "start", "r3", "op"), /Unknown order/);
});

test("a stop retry with the same request completes child revocation before acknowledging", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  const revoked: string[] = [];
  const store = f.store as unknown as { cancelTask: (key: string, id: string) => Promise<void> };
  const original = store.cancelTask.bind(f.store); let fail = true;
  store.cancelTask = async (k, id) => { if (fail) { fail = false; throw Error("disk gone"); } revoked.push(id); return original(k, id); };
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /disk gone/);
  assert.equal(f.task().state, "stopped", "the stop itself is durable");
  assert.match(await f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /Gestoppt/);
  assert.deepEqual(revoked, ["t1"], "the retry revoked the order's children");
});

test("start after an incomplete stop first completes the revocation, and refuses when it cannot", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  const revoked: string[] = [];
  const store = f.store as unknown as { cancelTask: (key: string, id: string) => Promise<void> };
  const original = store.cancelTask.bind(f.store); let failures = 2;
  store.cancelTask = async (k, id) => { if (failures-- > 0) throw Error("disk gone"); revoked.push(id); return original(k, id); };
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /disk gone/);
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "start", "g1", "op"), /disk gone/, "no start while the stop is unreconciled");
  assert.equal(f.task().state, "stopped");
  assert.match(await f.harness.operatorOrderControl(f.ref.id, "start", "g2", "op"), /Gestartet/);
  assert.deepEqual(revoked, ["t1"], "revocation completed before the start");
});

test("concurrent stop and start are serialized: start waits for the complete revocation", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  const events: string[] = [];
  const store = f.store as unknown as { cancelTask: (key: string, id: string) => Promise<void> };
  const original = store.cancelTask.bind(f.store);
  let active = 0, overlap = 0;
  store.cancelTask = async (k, id) => { if (active++) overlap++; await new Promise(r => setTimeout(r, 50)); active--; events.push(`revoked:${id}`); return original(k, id); };
  const stop = f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op").then(r => { events.push("stop"); return r; });
  const start = f.harness.operatorOrderControl(f.ref.id, "start", "g1", "op").then(r => { events.push("start"); return r; });
  assert.match(await stop, /Gestoppt/); assert.match(await start, /Gestartet/);
  assert.equal(events.indexOf("start") > events.indexOf("revoked:t1"), true, events.join(","));
  assert.notEqual(f.task().state, "stopped");
  assert.equal(overlap, 0, "control operations of one order never interleave");
});

test("crash after the durable stop: the restored turn of the stopped order does not run again", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orders-crash-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  const ref = await store.enrollTask(key, "t1", "Teste es", "t1", "operator");
  const prompts: string[] = [];
  const harness = new Harness({ runtime: new FakeRuntime(text => { prompts.push(text); return "done"; }), tickMs: 60_000, busyMode: "queue", log: () => {},
    executionStore: store, taskLifecycle: { enabled: true } });
  harness.onStateChange = async () => {};
  harness.addChannel(new NamedChannel("webui", "webui:local"));
  // Saved state at the crash: the stop is durable, the interrupted turn is still in the inbox.
  harness.restoreSessions([{ key, replyTo: { channel: "webui", target: "c1" }, tasks: [{ id: "t1", taskRef: ref, original: "Teste es", state: "stopped", depth: 1,
    recoveryEnrollment: "current", anchor: { id: "t1", task: "Teste es", receivedAt: 1 }, operatorControl: [{ request: "s1", action: "stop", actor: "op", at: 1 }] }] }]);
  harness.restorePending([{ source: "channel", sessionKey: key, sender: "webui:local", text: "Teste es", id: "t1", taskId: "t1", started: true, operatorSeq: 1,
    replyTo: { channel: "webui", target: "c1" } }]);
  await harness.start(); t.after(() => harness.stop(1000)); harness.releaseRestored();
  for (let i = 0; i < 3; i++) { await harness.tick(); await new Promise(r => setTimeout(r, 100)); }
  assert.equal(prompts.length, 0, "the stopped order's restored turn did not run");
  assert.equal(harness.taskBudgetStatus(key, "t1").task.state, "stopped");
});

test("stop fences every chat carrying the order, not only the newest one", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  f.harness.restoreSessions([{ key: "matrix:room", replyTo: { channel: "matrix", target: "room" }, tasks: [{ id: "m1", taskRef: structuredClone(f.ref), original: "JA? DANN TESTE ES?!",
    state: "active", depth: 0, recoveryEnrollment: "current", anchor: { id: "m1", task: "JA? DANN TESTE ES?!", receivedAt: 2 } }] }]);
  const revoked: string[] = [];
  const store = f.store as unknown as { cancelTask: (key: string, id: string) => Promise<void> };
  const original = store.cancelTask.bind(f.store);
  store.cancelTask = async (k, id) => { revoked.push(`${k}/${id}`); return original(k, id); };
  assert.match(await f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /Gestoppt/);
  assert.equal(f.harness.taskBudgetStatus("matrix:room", "m1").task.state, "stopped");
  assert.equal(f.task().state, "stopped");
  assert.deepEqual(revoked.sort(), ["matrix:room/m1", "webui:c1/t1"]);
});

test("start refuses while a worker of the same order is live in another chat, without revoking it", async t => {
  const f = await fixture(t);
  f.harness.restoreSessions([{ key: "matrix:room", replyTo: { channel: "matrix", target: "room" }, tasks: [{ id: "m1", taskRef: structuredClone(f.ref), original: "JA? DANN TESTE ES?!",
    state: "waiting", depth: 0, recoveryEnrollment: "current", anchor: { id: "m1", task: "JA? DANN TESTE ES?!", receivedAt: 2 } }] }]);
  // The live worker belongs to the WebUI carrier; start selects the other (equal-generation) carrier.
  const child = await f.store.submit(key, "req-t1", "worker", "direct", 1, { taskId: "t1", original: "JA? DANN TESTE ES?!", depth: 0, expiresAt: Date.now() + 3_600_000 });
  await f.store.claim(child.id);
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "start", "g1", "op"), /still active/);
  assert.equal(f.store.list(key).find(e => e.id === child.id)!.status, "running", "the live worker is untouched");
  assert.equal(f.harness.taskBudgetStatus("matrix:room", "m1").task.state, "waiting", "no duplicate carrier was activated");
});

test("start honours the earliest deadline of every carrier and shows live work from any chat", async t => {
  const f = await fixture(t);
  const later = Date.now() + 3_600_000;
  f.harness.restoreSessions([{ key: "matrix:room", replyTo: { channel: "matrix", target: "room" }, tasks: [{ id: "m1", taskRef: structuredClone(f.ref), original: "JA? DANN TESTE ES?!",
    state: "blocked", depth: 0, recoveryEnrollment: "current", anchor: { id: "m1", task: "JA? DANN TESTE ES?!", receivedAt: 2 } }] }]);
  const carrier = (k: string) => (f.harness as unknown as { tasks(s: unknown): DurableTask[] }).tasks(f.harness.state(k))[0];
  // The WebUI carrier's deadline expired; start would select the newer matrix carrier without one.
  carrier(key).expiresAt = Date.now() - 1;
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "start", "g1", "op"), /deadline expired/);
  assert.equal(f.task().state, "blocked");
  carrier(key).expiresAt = later;
  assert.match(await f.harness.operatorOrderControl(f.ref.id, "start", "g2", "op"), /Gestartet/);
  const started = [f.task(), f.harness.taskBudgetStatus("matrix:room", "m1").task].find(task => task.state === "active")!;
  assert.equal(started.expiresAt, later, "the started carrier keeps the binding deadline");
  const child = await f.store.submit("matrix:room", "req-m1", "worker", "direct", 1, { taskId: "m1", original: "JA? DANN TESTE ES?!", depth: 0, expiresAt: later });
  assert.equal(f.harness.orderRuntime(f.ref.id), "eingereiht", "a queued worker does not make the order look active");
  await f.store.claim(child.id);
  assert.equal(f.harness.orderRuntime(f.ref.id), "Worker aktiv", "claimed work in another chat is shown");
});

test("stop aborts a running turn that has no delivery ID (console/timer input)", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orders-noid-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  const runtime = new FakeRuntime(() => "done");
  let held: (() => void) | undefined;
  const entered = Promise.withResolvers<void>();
  const open = runtime.open.bind(runtime);
  runtime.open = async (...args) => {
    const session = await open(...args); held ??= runtime.sessions.get(args[0])!.hold();
    const prompt = session.prompt.bind(session);
    session.prompt = (...input) => { const result = prompt(...input); entered.resolve(); return result; };
    return session;
  };
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", log: () => {}, executionStore: store, taskLifecycle: { enabled: true } });
  harness.onStateChange = async () => {};
  const ch = new NamedChannel("console"); harness.addChannel(ch);
  await harness.start(); t.after(() => harness.stop(1000));
  await ch.deliver!({ source: "channel", sessionKey: "console:local", text: "Teste es", replyTo: { channel: "console", target: "local" } });
  await entered.promise;
  const s = harness.state("console:local");
  assert.ok(s.current && !s.current.id, "the running turn has no delivery ID");
  const order = store.tasks().at(-1)!;
  assert.match(await harness.operatorOrderControl(order.id, "stop", "s1", "op"), /Gestoppt/);
  assert.equal(runtime.sessions.get("console:local")!.aborted, 1, "the running prompt was aborted");
  await harness.drained();
  assert.equal(harness.orderRuntime(order.id), "gestoppt");
});

test("a failed stop save rolls back every carrier, so a retry really stops", async t => {
  const f = await fixture(t, { state: "stopped", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  f.harness.restoreSessions([{ key: "matrix:room", replyTo: { channel: "matrix", target: "room" }, tasks: [{ id: "m1", taskRef: structuredClone(f.ref), original: "JA? DANN TESTE ES?!",
    state: "active", depth: 0, recoveryEnrollment: "current", anchor: { id: "m1", task: "JA? DANN TESTE ES?!", receivedAt: 2 } }] }]);
  const save = f.harness.onStateChange!; let fail = true;
  f.harness.onStateChange = async () => { if (fail) { fail = false; throw Error("disk full"); } return save(); };
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /disk full/);
  assert.equal(f.task().operatorControl, undefined, "no receipt survives the failed save on the already stopped carrier");
  assert.match(await f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /Gestoppt/);
  assert.equal(f.harness.taskBudgetStatus("matrix:room", "m1").task.state, "stopped", "the retry stopped the live carrier");
});

test("a failed stop save keeps dropped-but-unsaved inputs held", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  const h = f.harness as unknown as { inbox: { unsaved: Set<unknown> } };
  const input = { source: "cron" as const, sessionKey: key, text: "continue", id: "c1", taskId: "t1" };
  f.harness.state(key).queue.push(input); h.inbox.unsaved.add(input);
  f.harness.onStateChange = async () => { throw Error("disk full"); };
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /disk full/);
  assert.ok(f.harness.state(key).queue.includes(input));
  assert.ok(h.inbox.unsaved.has(input), "the restored input is still held until durably saved");
});

test("stopping an order steered into another order's running prompt is refused before any change", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  const other = { source: "channel" as const, sessionKey: key, text: "anderer Auftrag", id: "o1", taskId: "other" };
  const steered = { source: "channel" as const, sessionKey: key, text: "JA? DANN TESTE ES?!", id: "t1", taskId: "t1" };
  f.harness.state(key).tasks!.push({ id: "other", original: "anderer Auftrag", state: "active", depth: 0, recoveryEnrollment: "current" });
  const s = f.harness.state(key);
  s.current = other; s.running = true; s.steered = [steered];
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /another order's running turn/);
  assert.equal(f.task().state, "active", "nothing changed");
  assert.equal(f.task().operatorControl, undefined);
  assert.equal(s.current, other, "the other order's turn is untouched");
  assert.equal(f.harness.state(key).tasks!.find(t => t.id === "other")!.state, "active");
  s.current = undefined; s.running = false; s.steered = undefined;
});

test("a failed stop save keeps input that arrived while the save was pending", async t => {
  const f = await fixture(t, { state: "active", closureOnly: undefined, evidenceStalled: undefined, evidenceQuestion: undefined, evidenceAsked: undefined, repetition: undefined, depth: 0 });
  const s = f.harness.state(key);
  const own = { source: "cron" as const, sessionKey: key, text: "continue", id: "c1", taskId: "t1" };
  const arrived = { source: "channel" as const, sessionKey: key, text: "neue Nachricht", id: "n1" };
  s.queue.push(own);
  f.harness.onStateChange = async () => { s.queue.push(arrived); throw Error("disk full"); };
  await assert.rejects(f.harness.operatorOrderControl(f.ref.id, "stop", "s1", "op"), /disk full/);
  assert.deepEqual(s.queue.map(input => input.id), ["c1", "n1"], "the removed input is back and the new one is kept");
});

test("the answer to an operator command is marked as a notice, so a surface can set it apart from the agent's own output", async t => {
  const f = await fixture(t);
  await f.send(`/orders done ${f.ref.id}`);
  const answers = f.webui.sent.filter(m => /Auftrag erledigt/.test(m.text));
  assert.equal(answers.length, 1, JSON.stringify(f.webui.sent.map(m => m.text)));
  assert.equal(answers[0].meta?.notice, true, "command replies carry notice");
  assert.equal(answers[0].meta?.outcome, undefined, "a notice is not a turn outcome");
  f.webui.sent.length = 0;
  await f.send("/orders");
  assert.ok(f.webui.sent.length > 0 && f.webui.sent.every(m => m.meta?.notice === true), "listing orders is a command reply too");
});

test("the agent's own reply to a normal message is NOT marked as a notice", async t => {
  const f = await fixture(t);
  await f.send("Hallo, wie geht es?");
  assert.ok(f.webui.sent.length > 0, "the agent answered");
  assert.ok(f.webui.sent.every(m => m.meta?.notice !== true), JSON.stringify(f.webui.sent.map(m => [m.text, m.meta])));
});
