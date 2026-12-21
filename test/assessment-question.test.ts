import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg, ROOM } from "./fakes.js";
import { hostTimeContext, renderCompletionPrompt } from "../src/completion-budget.js";

const QUESTION = "Bitte bestätigen, ob „heute Abend nach 18 Uhr“ den 30.11.2026 ab 18:00 Europe/Berlin meint.";

test("restart drops only retired internal questions, not real operator-facing messages", () => {
  const h = new Harness({runtime:new FakeRuntime(() => "unused")});
  const entry = {sessionKey:"mem:room1",to:ROOM,text:"❓ Question"};
  h.restoreOutbox(["assessment-question:task:1:0","evidence-stalled:task:1","answer","approval:1"]
    .map(id => ({...entry,id})));
  assert.deepEqual(h.outboxEntries().map(e => e.id), ["answer","approval:1"]);
});

test("assessor uncertainty stays internal, pauses the order and new input re-arms review", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "assess-q-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  let now = 1_000_000, calls = 0, answered = false;
  const h = new Harness({ runtime: new FakeRuntime(() => "Ok, notiert."), executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async (input, _reply, _signal, diagnostic) => {
      calls++;
      if (answered && input.source !== "channel") return { state: "waiting", next: "STA-Release nach 18 Uhr" };
      diagnostic?.("inconclusive", { cause: "uncertain", reason: QUESTION });
      return undefined;
    } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "STA neu starten, heute Abend nach 18 Uhr", "order", "operator");
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "STA neu starten, heute Abend nach 18 Uhr", state: "active", depth: 1,
    recoveryEnrollment: "current", lastReply: "Notiert: STA nach 18 Uhr.", anchor: { id: "order", task: "STA neu starten, heute Abend nach 18 Uhr", receivedAt: 1, replyTo: ROOM } }] }]);
  for (let i = 0; i < 12; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  const task = () => h["tasks"](h.sessions.get("mem:room1")!).find((item: { id: string }) => item.id === "order");
  const questions = () => channel.sent.filter(m => m.text.includes("heute Abend nach 18 Uhr") && m.text.includes("❓"));
  assert.equal(questions().length, 0);
  assert.equal(task().evidenceMissing, QUESTION);
  assert.equal(store.taskIsOpen(ref), true);
  assert.equal(task().recoveryAdmission, undefined);
  assert.equal(task().state, "blocked", "paused instead of silently retrying the same question");
  assert.ok(calls <= 3, `no endless invisible reassessment (${calls})`);
  const before = calls;
  for (let i = 0; i < 4; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.equal(calls, before, "no reminders and no further reassessments while unanswered");
  answered = true;
  await h.submit({ ...msg("Ja, heute 30.11. ab 18:00 deutscher Zeit."), id: "answer" }); await h.drained();
  for (let i = 0; i < 3; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.ok(calls > before, "the operator's answer re-arms a reassessment");
  assert.notEqual(task().evidenceStalled, true);
  assert.equal(questions().length, 0, "still no internal chat question");
});

test("relative operator times are resolved against the agent timezone and the task's received date", () => {
  const received = Date.UTC(2026, 10, 30, 12, 24); // 13:24 Europe/Berlin
  const input = { source: "channel" as const, sessionKey: "k", text: "heute Abend nach 18 Uhr",
    completionAnchor: { id: "a", task: "STA heute Abend nach 18 Uhr", receivedAt: received, operatorSentAt: received } };
  const facts = hostTimeContext(input, { task: "x", timezone: "Europe/Berlin" }, received + 60_000);
  assert.match(facts, /agent timezone "Europe\/Berlin"/);
  assert.match(facts, /original task: Mon 2026-11-30 13:24/);
  assert.match(facts, /do not return uncertain merely to confirm that date or timezone/);
  assert.match(facts, /binding restriction: no work it gates may start before it/);
  assert.doesNotMatch(facts, /return continue/, "host time facts never steer the assessor toward productive admission");
  assert.equal(hostTimeContext(input, { task: "x" }, received), "", "no configured timezone, no invented facts");
  const rendered = renderCompletionPrompt(() => "BASE", input, "reply", { task: "x", timezone: "Europe/Berlin" }, () => received);
  assert.match(rendered!, /\nBASE\nHOST TIME FACTS/);
});

test("relative times get a reference date only from their own message's host timestamp", () => {
  const zone = { task: "x", timezone: "Europe/Berlin" };
  const now = Date.UTC(2026, 11, 1, 8, 0);
  const missing = { source: "channel" as const, sessionKey: "k", text: "heute Abend", completionAnchor: { id: "a", task: "heute Abend", receivedAt: 5, operatorSentAt: Number.NaN } };
  assert.equal(hostTimeContext(missing, zone, now), "", "no valid timestamp: no claim that relative times are resolvable");
  const withLater = { source: "channel" as const, sessionKey: "k", text: "x",
    completionAnchor: { id: "a", task: "STA nach dem Release", receivedAt: 7, operatorSentAt: Date.UTC(2026, 10, 29, 9, 0) },
    completionContext: { recent: [], tasks: [], retained: { original: "", technical: "open", recentMessages: [],
      order: { laterOperatorMessagesSameConversation: [{ at: Date.UTC(2026, 10, 30, 12, 24), text: "heute Abend nach 18 Uhr" }] } } } } as never;
  const facts = hostTimeContext(withLater, zone, now);
  assert.match(facts, /original task: Sun 2026-11-29 10:00/);
  assert.doesNotMatch(facts, /later operator message/, "ledger enrollment times are not ingress times: later messages stay unresolved");
  assert.match(facts, /THAT message's own local date/);
});

test("changing explicit questions also pause after three assessment attempts; no invisible polling loop", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "assess-q2-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  let now = 1_000_000, calls = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async (_input, _reply, _signal, diagnostic) => {
      calls++;
      if (calls === 1) diagnostic?.("technical", { cause: "timeout" });
      else diagnostic?.("inconclusive", { cause: "uncertain", reason: `Frage Nummer ${calls}?` });
      return undefined;
    } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "STA neu starten", "order", "operator");
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "STA neu starten", state: "active", depth: 1,
    recoveryEnrollment: "current", lastReply: "Notiert.", anchor: { id: "order", task: "STA neu starten", receivedAt: 1, replyTo: ROOM } }] }]);
  for (let i = 0; i < 4; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.equal(calls, 3, "changing question wording cannot purchase indefinite assessment");
  assert.equal(channel.sent.filter(m => m.text.includes("Frage Nummer")).length, 0, "no assessor reasoning in chat");
  for (let i = 0; i < 4; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.equal(calls, 3, "no more inference until operator input");
});

test("the real rendered completion prompt resolves relative times from host facts without a conflicting uncertain rule", async () => {
  const { completionPrompt } = await import("../src/builtin-plugins/completion-prompt.js");
  const received = Date.UTC(2026, 10, 30, 12, 24);
  const input = { source: "channel" as const, sessionKey: "k", text: "STA neu starten, heute Abend nach 18 Uhr",
    completionAnchor: { id: "a", task: "STA neu starten, heute Abend nach 18 Uhr", receivedAt: received, operatorSentAt: received } };
  const text = renderCompletionPrompt(completionPrompt, input, "Notiert.", { task: input.text, timezone: "Europe/Berlin" }, () => received + 60_000)!;
  assert.ok(text, "fits the budget");
  assert.doesNotMatch(text, /not represented by a numeric grant, return uncertain;/, "no blanket uncertain rule contradicting the host facts");
  assert.match(text, /resolve it only from explicit dates or the trusted HOST TIME FACTS/);
  assert.match(text, /HOST TIME FACTS \(trusted host data\): agent timezone "Europe\/Berlin"; now local Mon 2026-11-30 13:25; operator message local send times — original task: Mon 2026-11-30 13:24/);
  assert.match(text, /grants no earlier start/);
});

test("a retained order without an authentic ingress time never gets the reassessment time as its send time", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "assess-q3-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  const prompts: string[] = [];
  const now = Date.UTC(2026, 11, 1, 8, 0);
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async (input, reply) => {
      prompts.push(renderCompletionPrompt(() => "BASE", input, reply, { task: input.text, timezone: "Europe/Berlin" }, () => now) ?? "");
      return undefined;
    } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "heute Abend nach 18 Uhr STA", "order", "operator");
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "heute Abend nach 18 Uhr STA", state: "active", depth: 1,
    recoveryEnrollment: "current", lastReply: "Notiert." }] }]); // no anchor: legacy task
  await h.tick(); await h.drained();
  assert.ok(prompts.length >= 1, "reassessed");
  for (const text of prompts) assert.doesNotMatch(text, /original task:/, "the fallback anchor's reassessment time is not a trusted send time");
});

test("the channel's own send time (not host receipt or replay time) becomes the trusted send time", async t => {
  let seen: Array<number | undefined> = [];
  let now = Date.UTC(2026, 11, 1, 0, 30); // replayed after midnight
  const h = new Harness({ runtime: new FakeRuntime(() => "ok"), now: () => now,
    completionCheck: async input => { seen.push(input.completionAnchor?.operatorSentAt); return { state: "completed" }; } });
  const channel = new MemoryChannel(); h.addChannel(channel); t.after(() => h.stop(0));
  const sent = Date.UTC(2026, 10, 30, 22, 50);
  await h.submit({ ...msg("heute Abend nach 18 Uhr"), id: "a", sentAt: sent }); await h.drained();
  await h.submit({ ...msg("ohne Sendezeit"), id: "b" }); await h.drained();
  await h.submit({ ...msg("aus der Zukunft"), id: "c", sentAt: now + 3_600_000 }); await h.drained();
  assert.deepEqual(seen, [sent, undefined, undefined], "replayed: original send time; unknown/implausible: unresolved, never host time");
});

test("a placeholder uncertainty without rationale never becomes an operator question", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "assess-q4-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(home, "executions.json"), { now: () => Date.now() }); await store.load();
  let now = 1_000_000, calls = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => "unused"), executionStore: store, taskLifecycle: { enabled: true }, now: () => now,
    completionCheck: async (_input, _reply, _signal, diagnostic) => {
      calls++; diagnostic?.("inconclusive", { cause: "uncertain", reason: "Provider returned uncertainty without a rationale.", generated: true }); return undefined;
    } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const ref = await store.enrollTask("mem:room1", "order", "STA neu starten", "order", "operator");
  h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "order", taskRef: ref, original: "STA neu starten", state: "active", depth: 1,
    recoveryEnrollment: "current", lastReply: "Notiert.", anchor: { id: "order", task: "STA neu starten", receivedAt: 1, replyTo: ROOM } }] }]);
  for (let i = 0; i < 4; i++) { now += 3_700_000; await h.tick(); await h.drained(); }
  assert.ok(calls >= 3);
  assert.equal(channel.sent.filter(m => m.text.includes("without a rationale")).length, 0);
});


test("a persisted anchor with the never-released host receipt field is not trusted as a send time", () => {
  const input = { source: "channel" as const, sessionKey: "k", text: "heute Abend",
    completionAnchor: { id: "a", task: "heute Abend", receivedAt: 5, operatorReceivedAt: Date.UTC(2026, 10, 30, 23, 30) } } as never;
  assert.equal(hostTimeContext(input, { task: "x", timezone: "Europe/Berlin" }, Date.UTC(2026, 11, 1, 8, 0)), "");
});
