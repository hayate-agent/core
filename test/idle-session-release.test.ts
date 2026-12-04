import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness } from "../src/harness.js";
import { defaultConfig } from "../src/config.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

function setup(idleSessionReleaseMs?: number) {
  let now = 1_000_000;
  const runtime = new FakeRuntime();
  const disposed: string[] = [];
  const control = { checkpointFails: false, shutdownFails: false };
  const open = runtime.open.bind(runtime);
  runtime.open = async (key, options) => {
    const session = await open(key, options);
    const dispose = session.dispose?.bind(session);
    (session as any).dispose = async () => { disposed.push(key); await dispose?.(); };
    // Durable-first contract of RuntimeSession.release.
    (session as any).release = async () => {
      if (control.checkpointFails) throw Error("checkpoint store unavailable");
      await (session as any).dispose();
      if (control.shutdownFails) throw Object.assign(Error("shutdown failed"), { sessionClosed: true });
    };
    return session;
  };
  const h = new Harness({ runtime, tickMs: 1_000_000, busyMode: "queue", now: () => now, idleSessionReleaseMs, log: () => {} });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  return { h, runtime, disposed, control, advance: (ms: number) => { now += ms; } };
}

test("an idle conversation releases its live runtime and reopens it on the next turn", async t => {
  const { h, runtime, disposed, advance } = setup(60_000);
  t.after(() => h.stop(0));
  await h.accept(msg("hello")); await h.waitForSessionIdle("mem:room1");
  assert.equal(runtime.opened.length, 1);
  advance(30_000); await h.tick();
  assert.deepEqual(disposed, [], "not idle long enough");
  advance(31_000); await h.tick(); await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(disposed, ["mem:room1"], "released after the idle interval");
  assert.equal(h.sessions.get("mem:room1")!.session, undefined);
  await h.accept(msg("again")); await h.waitForSessionIdle("mem:room1");
  assert.equal(runtime.opened.length, 2, "reopened (not fresh) for the next turn");
  assert.equal(runtime.opened[1]!.fresh, false);
});

test("a conversation with queued, running or outstanding work is never released; 0 disables", async t => {
  const { h, disposed, advance } = setup(60_000);
  t.after(() => h.stop(0));
  await h.accept(msg("hello")); await h.waitForSessionIdle("mem:room1");
  const s = h.sessions.get("mem:room1")!;
  s.queue.push(msg("pending"));
  advance(120_000);
  s.running = true; await h.tick(); s.running = false;
  assert.deepEqual(disposed, []);
  s.queue.length = 0;
  const off = setup(0); t.after(() => off.h.stop(0));
  await off.h.accept(msg("hi")); await off.h.waitForSessionIdle("mem:room1");
  off.advance(10 * 3_600_000); await off.h.tick();
  assert.deepEqual(off.disposed, []);
});

test("loop.idleSessionReleaseMs is validated", () => {
  assert.equal(defaultConfig({ home: "/tmp/x", loop: { idleSessionReleaseMs: 0 } as any }).loop.idleSessionReleaseMs, 0);
  assert.equal(defaultConfig({ home: "/tmp/x", loop: { idleSessionReleaseMs: 600_000 } as any }).loop.idleSessionReleaseMs, 600_000);
  for (const bad of [1000, -1, 1.5, "60000"]) assert.throws(() => defaultConfig({ home: "/tmp/x", loop: { idleSessionReleaseMs: bad } as any }), /idleSessionReleaseMs/);
});

test("a failed release checkpoint keeps the live session attached (nothing lost) and retries later", async t => {
  const { h, runtime, disposed, control, advance } = setup(60_000);
  t.after(() => h.stop(0));
  await h.accept(msg("hello")); await h.waitForSessionIdle("mem:room1");
  const live = h.sessions.get("mem:room1")!.session;
  control.checkpointFails = true;
  advance(120_000); await h.tick(); await new Promise(r => setTimeout(r, 5));
  assert.equal(h.sessions.get("mem:room1")!.session, live, "session must stay attached when it could not be made durable");
  assert.deepEqual(disposed, []);
  await h.accept(msg("again")); await h.waitForSessionIdle("mem:room1");
  assert.equal(runtime.opened.length, 1, "the next turn continues the same live session");
  control.checkpointFails = false;
  advance(120_000); await h.tick(); await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(disposed, ["mem:room1"]);
});

test("a runtime without durable release support is never released", async t => {
  let now = 0; const runtime = new FakeRuntime();
  const h = new Harness({ runtime, tickMs: 1_000_000, busyMode: "queue", now: () => now, idleSessionReleaseMs: 60_000, log: () => {} });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  await h.accept(msg("hello")); await h.waitForSessionIdle("mem:room1");
  now += 3_600_000; await h.tick();
  assert.ok(h.sessions.get("mem:room1")!.session);
});

test("PiSession.release checkpoints durably before closing and stays open when the checkpoint fails", async () => {
  const { PiSession } = await import("../src/runtime/pi.js");
  const calls: string[] = []; let fail = true;
  const sdk = { isStreaming: false, isCompacting: false, sessionManager: { getSessionFile: () => undefined },
    extensionRunner: { emit: async (e: { type: string }) => { calls.push(e.type); } }, dispose: () => { calls.push("sdk-dispose"); } };
  const pi = new PiSession(sdk as never, {} as never, {}, async () => { calls.push("checkpoint"); if (fail) throw Error("store down"); });
  await assert.rejects(pi.release(), /store down/);
  assert.deepEqual(calls, ["checkpoint"], "no shutdown/dispose after a failed checkpoint");
  fail = false; calls.length = 0;
  await pi.release();
  assert.equal(calls[0], "checkpoint");
  assert.ok(calls.includes("session_shutdown") && calls.includes("sdk-dispose"));
});

test("a session closed by a failing shutdown is detached and never reused", async t => {
  const { h, runtime, control, advance } = setup(60_000);
  t.after(() => h.stop(0));
  await h.accept(msg("hello")); await h.waitForSessionIdle("mem:room1");
  control.shutdownFails = true;
  advance(120_000); await h.tick(); await new Promise(r => setTimeout(r, 5));
  assert.equal(h.sessions.get("mem:room1")!.session, undefined);
  await h.accept(msg("again")); await h.waitForSessionIdle("mem:room1");
  assert.equal(runtime.opened.length, 2, "reopened instead of reusing the closed session");
});

test("PiSession.release marks a failure after the durable checkpoint as sessionClosed", async () => {
  const { PiSession } = await import("../src/runtime/pi.js");
  let checkpoints = 0;
  const sdk = { isStreaming: false, isCompacting: false, sessionManager: { getSessionFile: () => undefined },
    extensionRunner: { emit: async () => {} }, dispose: () => {} };
  const pi = new PiSession(sdk as never, {} as never, {}, async () => { if (++checkpoints > 1) throw Error("final checkpoint failed"); });
  await assert.rejects(pi.release(), (e: any) => e.sessionClosed === true && /final checkpoint failed/.test(e.message));
});

test("a released session reopens by its exact identity, not the most recent conversation", async t => {
  const { h, runtime, advance } = setup(60_000);
  t.after(() => h.stop(0));
  const options: Array<Record<string, unknown>> = [];
  const open = runtime.open.bind(runtime);
  runtime.open = async (key, o = {}) => { options.push({ ...o }); const session = await open(key, o); const id = o.sessionId ?? `recent-${options.length}`;
    (session as any).status = () => ({ sessionId: id, busy: false }); return session; };
  await h.resumeSession("mem:room1", "older-session");
  advance(120_000); await h.tick(); await new Promise(r => setTimeout(r, 5));
  assert.equal(h.sessions.get("mem:room1")!.session, undefined, "released");
  await h.accept(msg("again")); await h.waitForSessionIdle("mem:room1");
  assert.deepEqual(options.at(-1), { sessionId: "older-session" }, "reopens the released conversation exactly");
  assert.equal(h.sessions.get("mem:room1")!.session!.status().sessionId, "older-session");
});

test("a cron turn waits for an in-progress release of its bound session and reopens that exact session", async t => {
  let now = 1_000_000; const runtime = new FakeRuntime(); const options: Array<Record<string, unknown>> = [];
  let finish!: () => void; const gate = new Promise<void>(r => { finish = r; });
  const open = runtime.open.bind(runtime);
  runtime.open = async (key, o = {}) => { options.push({ ...o }); const session = await open(key, o); const id = o.sessionId ?? "cron-bound";
    (session as any).status = () => ({ sessionId: id, busy: false });
    (session as any).release = async () => { await gate; };
    return session; };
  const h = new Harness({ runtime, tickMs: 1_000_000, busyMode: "queue", now: () => now, idleSessionReleaseMs: 60_000, log: () => {} });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const key = "cron:job";
  h.restoreSessions([{ key, tasks: [{ id: "cron-task", original: "x", state: "active", depth: 0, runtimeSessionId: "cron-bound" } as never] }]);
  await h.sessionFor(key);
  now += 120_000; await h.tick(); // release starts, blocked on its checkpoint
  await h.accept({ sessionKey: key, text: "tick", source: "cron", taskId: "cron-task", replyTo: { channel: "mem", target: "room1" } } as never);
  await new Promise(r => setTimeout(r, 10));
  finish(); await h.waitForSessionIdle(key);
  assert.equal(h.sessions.get(key)!.session!.status().sessionId, "cron-bound", "cron keeps its bound transcript");
  assert.ok(options.slice(1).every(o => o.sessionId === "cron-bound"), JSON.stringify(options));
});

test("shutdown waits for an in-progress release checkpoint before disposing the session", async () => {
  let now = 1_000_000; const runtime = new FakeRuntime(); const calls: string[] = [];
  let finish!: () => void; const gate = new Promise<void>(r => { finish = r; });
  const open = runtime.open.bind(runtime);
  runtime.open = async (key, o = {}) => { const session = await open(key, o);
    (session as any).release = async () => { calls.push("checkpoint-start"); await gate; calls.push("checkpoint-done"); calls.push("release-dispose"); };
    (session as any).dispose = async () => { calls.push("dispose"); };
    return session; };
  const h = new Harness({ runtime, tickMs: 1_000_000, busyMode: "queue", now: () => now, idleSessionReleaseMs: 60_000, log: () => {} });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  await h.accept(msg("hello")); await h.waitForSessionIdle("mem:room1");
  now += 120_000; await h.tick();
  assert.deepEqual(calls, ["checkpoint-start"]);
  const stopping = h.stop(5_000);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls, ["checkpoint-start"], "no dispose while the release checkpoint is pending");
  finish(); await stopping;
  assert.deepEqual(calls, ["checkpoint-start", "checkpoint-done", "release-dispose"], "released session is not disposed twice");
});
