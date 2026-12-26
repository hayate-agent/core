import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IdleRestartGate, IDLE_RESTART_MAX_WAIT_MS, UPDATE_DRAIN_GRACE_MS } from "../src/idle-restart.js";
import { SettingsService, runtimeSettingsDefaults } from "../src/settings.js";
import { defaultConfig } from "../src/config.js";
import { type CommandContext, installCommands } from "../src/commands.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

const fast = { pollMs: 1, settleMs: 5 };

test("prepared update restarts only after idle has held for the settle period", async () => {
  let idle = false;
  const restarts: string[] = [];
  const gate = new IdleRestartGate({ ...fast, maxWaitMs: 60_000, isIdle: () => idle, restart: reason => { restarts.push(reason); } });
  const done = gate.request();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(restarts, [], "never restarts while a turn runs");
  idle = true;
  await done;
  assert.deepEqual(restarts, ["idle"]);
});

test("a short idle gap between turns does not trigger the restart", async () => {
  let idle = false, flips = 0;
  const restarts: string[] = [];
  const gate = new IdleRestartGate({ pollMs: 1, settleMs: 30, maxWaitMs: 60_000,
    isIdle: () => { flips++; return idle && flips % 5 !== 0; }, restart: reason => { restarts.push(reason); } });
  const done = gate.request();
  idle = true;
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual(restarts, []);
  idle = true; flips = 1; // stable from here on
  const stable = setInterval(() => { flips = 1; }, 1);
  await done; clearInterval(stable);
  assert.deepEqual(restarts, ["idle"]);
});

test('deadline drains once and activates after dispatcher handoff without waiting for global idle', async () => {
  let tick = 0, drains = 0;
  const restarts: string[] = [];
  const gate = new IdleRestartGate({pollMs:1,settleMs:3,maxWaitMs:0,
    now:()=>tick, beforeCheck:async()=>{tick++;},
    isIdle:()=>false, requireIdle:()=>false,
    dispatcherBusy:()=>tick<=3, beginDrain:()=>{drains++;},
    restart:reason=>{restarts.push(reason+':'+tick);}});
  const keepAlive = setInterval(()=>{},1000);
  try { await gate.request(); } finally { clearInterval(keepAlive); }
  assert.equal(drains,1);
  assert.deepEqual(restarts,['max-wait:4']);
});

test("permanently busy dispatcher gets one bounded grace and one durable restart", async () => {
  const deadline = IDLE_RESTART_MAX_WAIT_MS;
  const end = deadline + UPDATE_DRAIN_GRACE_MS;
  const times = [deadline - 1, deadline, end - 1, end];
  const events: string[] = [];
  let at = 0;
  const gate = new IdleRestartGate({ pollMs: 1, now: () => at, isIdle: () => true,
    dispatcherBusy: () => true,
    beforeCheck: async () => { at = times.shift() ?? end; },
    beginDrain: () => { events.push("drain:" + at); void gate.request(); },
    restart: reason => { events.push(reason + ":" + at); } });
  const limit = setTimeout(() => gate.cancel(), 1000);
  try { await gate.request(); } finally { clearTimeout(limit); }
  assert.deepEqual(events, ["drain:" + deadline, "max-wait:" + end]);
});

test("live idle-only or a longer wait releases dispatcher claims during grace", async () => {
  for (const idleOnly of [true, false]) {
    let at = 0;
    const events: string[] = [];
    const gate = new IdleRestartGate({ pollMs: 1, settleMs: 0, now: () => at,
      beforeCheck: async () => { at += UPDATE_DRAIN_GRACE_MS; },
      requireIdle: () => idleOnly && at > UPDATE_DRAIN_GRACE_MS,
      maxWaitMs: () => !idleOnly && at > UPDATE_DRAIN_GRACE_MS ? 600000 : 0,
      dispatcherBusy: () => at <= 2 * UPDATE_DRAIN_GRACE_MS, isIdle: () => true,
      beginDrain: () => { events.push("begin"); }, endDrain: () => { events.push("end"); },
      restart: reason => { events.push(reason); } });
    const limit = setTimeout(() => gate.cancel(), 1000);
    try { await gate.request(); } finally { clearTimeout(limit); }
    assert.deepEqual(events, ["begin", "end", "idle"]);
  }
});

test("idle-only timeout does not drain a busy dispatcher and waits for natural idle", async () => {
  let tick = 0, drains = 0;
  const reasons: string[] = [], logs: string[] = [];
  const gate = new IdleRestartGate({ pollMs: 1, settleMs: 0, maxWaitMs: 0,
    beforeCheck: async () => { tick++; }, dispatcherBusy: () => tick <= 3,
    isIdle: () => tick > 3, requireIdle: () => true,
    beginDrain: () => { drains++; }, log: line => logs.push(line),
    restart: reason => { reasons.push(reason); } });
  const keepAlive = setInterval(() => {}, 50);
  try {
    await gate.request();
    assert.equal(drains, 0);
    assert.equal(tick, 4);
    assert.deepEqual(reasons, ["idle"]);
    assert.equal(logs.filter(line => line.includes("idle-only")).length, 1);
  } finally { gate.cancel(); clearInterval(keepAlive); }
});

test("waiting is bounded: without any idle moment the restart still happens", async () => {
  const restarts: string[] = [];
  const gate = new IdleRestartGate({ ...fast, maxWaitMs: 20, isIdle: () => false, restart: reason => { restarts.push(reason); } });
  await gate.request();
  assert.deepEqual(restarts, ["max-wait"]);
});

test("repeated prepared notices share one waiter and cancel stops it", async () => {
  const restarts: string[] = [];
  const gate = new IdleRestartGate({ ...fast, maxWaitMs: 60_000, isIdle: () => false, restart: reason => { restarts.push(reason); } });
  const first = gate.request(), second = gate.request();
  assert.equal(first, second);
  assert.equal(gate.pending, true);
  gate.cancel();
  await first;
  assert.deepEqual(restarts, []);
  assert.equal(gate.pending, false);
});

test("harness reports restart idle only when no turn runs or waits to start", async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, busyMode: "queue", tickMs: 60_000, log: () => {} });
  harness.addChannel(new MemoryChannel());
  await harness.start();
  try {
    await harness.sessionFor("mem:room1");
    assert.equal(harness.restartIdle(), true);
    const session = runtime.sessions.get("mem:room1")!;
    let started!: () => void;
    const promptStarted = new Promise<void>(resolve => { started = resolve; });
    const release = session.hold(started);
    await harness.submit(msg("long task"));
    await promptStarted;
    assert.equal(harness.restartIdle(), false, "running turn blocks the restart");
    release();
    await harness.drained();
    assert.equal(harness.restartIdle(), true);
  } finally { await harness.stop(1000); }
});

test("idle only protects a worker beyond timeout, settles, and warns once", async () => {
  let busy = true, polls = 0;
  const logs: string[] = [], reasons: string[] = [];
  const gate = new IdleRestartGate({ ...fast, maxWaitMs: 0, isIdle: () => !busy,
    requireIdle: () => true, log: line => logs.push(line), restart: reason => { reasons.push(reason); },
    beforeCheck: async () => { polls++; } });
  const done = gate.request();
  const keepAlive = setInterval(() => {}, 50);
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(reasons, []);
    assert.equal(logs.filter(line => line.includes("idle-only")).length, 1);
    const before = polls;
    busy = false;
    await done;
    assert.ok(polls >= before + 2);
    assert.deepEqual(reasons, ["idle"]);
  } finally { gate.cancel(); clearInterval(keepAlive); }
});

test("live idle-only activation wins a simultaneous timeout; removing it restores the elapsed deadline", async () => {
  const reasons: string[] = [];
  let protectedNow = false, checks = 0;
  const gate = new IdleRestartGate({ ...fast, maxWaitMs: 0, isIdle: () => false,
    beforeCheck: async () => { protectedNow = ++checks === 1; }, requireIdle: () => protectedNow,
    restart: reason => { reasons.push(reason); } });
  const keepAlive = setInterval(() => {}, 50);
  try {
    await gate.request();
    assert.equal(checks, 2);
    assert.deepEqual(reasons, ["max-wait"]);
  } finally { gate.cancel(); clearInterval(keepAlive); }
});

test("cancel while settings refresh is pending cannot restart on expiry", async () => {
  const gate = new IdleRestartGate({ ...fast, maxWaitMs: 0, isIdle: () => false,
    beforeCheck: async () => { gate.cancel(); }, restart: () => assert.fail("cancelled") });
  await gate.request();
  assert.equal(gate.pending, false);
});

test("idle-only survives setting, resetting and reloading the threshold", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "idle-only-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "settings.local.yaml");
  const settings = new SettingsService(file, {});
  await writeFile(file, JSON.stringify({ updates: { requireIdle: true } }));
  await settings.load();
  await settings.setUpdateIdleWaitSeconds(0);
  assert.deepEqual(settings.effective().updates, { requireIdle: true, idleWaitSeconds: 0 });
  await settings.setUpdateIdleWaitSeconds(undefined);
  await settings.reload();
  assert.deepEqual(settings.effective().updates, { requireIdle: true });
  await writeFile(file, JSON.stringify({ updates: { requireIdle: "no" } }));
  await settings.reload();
  assert.ok(settings.diagnostics.length);
  assert.equal(settings.effective().updates?.requireIdle, true);
});

test("default maximum idle wait is 5 minutes", () => {
  assert.equal(IDLE_RESTART_MAX_WAIT_MS, 5 * 60_000);
});

test("a live change of the maximum wait applies to a restart already waiting", async () => {
  let maxWaitMs = 60_000;
  const restarts: string[] = [];
  const gate = new IdleRestartGate({ ...fast, maxWaitMs: () => maxWaitMs, isIdle: () => false, restart: reason => { restarts.push(reason); } });
  const done = gate.request();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(restarts, []);
  maxWaitMs = 0;
  await done;
  assert.deepEqual(restarts, ["max-wait"]);
});

test("installation config validates idleWaitSeconds", () => {
  assert.equal(defaultConfig({ home: "/tmp/x", updates: { idleWaitSeconds: 120 } }).updates?.idleWaitSeconds, 120);
  assert.throws(() => defaultConfig({ home: "/tmp/x", updates: { idleWaitSeconds: 3601 } }), /0 to 3600/);
  assert.throws(() => defaultConfig({ home: "/tmp/x", updates: { idleWaitSeconds: 1.5 } }), /0 to 3600/);
  assert.throws(() => defaultConfig({ home: "/tmp/x", updates: { other: 1 } as never }), /0 to 3600/);
});

test("runtime override persists, layers over the installation value and resets", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "idle-wait-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "settings.local.yaml");
  const service = () => new SettingsService(file, runtimeSettingsDefaults({ updates: { idleWaitSeconds: 600 } }));
  let settings = service(); await settings.load();
  assert.equal(settings.effective().updates?.idleWaitSeconds, 600);
  await settings.setUpdateIdleWaitSeconds(90);
  settings = service(); await settings.load();
  assert.equal(settings.effective().updates?.idleWaitSeconds, 90);
  await assert.rejects(settings.setUpdateIdleWaitSeconds(-1), /0 to 3600/);
  await assert.rejects(settings.setUpdateIdleWaitSeconds(4000), /0 to 3600/);
  assert.equal(settings.effective().updates?.idleWaitSeconds, 90);
  await settings.setUpdateIdleWaitSeconds(undefined);
  settings = service(); await settings.load();
  assert.equal(settings.effective().updates?.idleWaitSeconds, 600);
});

test("/update idle-wait shows, sets (seconds or minutes) and resets the maximum wait", async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", log: () => {} });
  harness.onStateChange = async () => {};
  const ch = new MemoryChannel(); harness.addChannel(ch);
  let seconds: number | undefined;
  const ctx: CommandContext = { harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
    personality: { current: undefined, available: async () => [], set: async () => {} }, admins: ["operator"], agent: "agent", restart: async () => {},
    updateIdleWait: { get: () => ({ seconds: seconds ?? 300, source: seconds === undefined ? "default" : "runtime override" }),
      set: async value => { seconds = value; }, pending: () => false } };
  installCommands(ctx);
  const send = async (text: string, sender = "operator") => { await harness.submit(msg(text, sender)); await harness.drained(); return ch.sent.at(-1)?.text ?? ""; };
  assert.match(await send("/update idle-wait"), /at most 300 s .*default/);
  assert.match(await send("/update idle-wait 2m"), /at most 120 s .*runtime override/);
  assert.equal(seconds, 120);
  assert.match(await send("/update idle-wait 45"), /at most 45 s/);
  assert.match(await send("/update idle-wait soon"), /usage/);
  assert.equal(seconds, 45);
  assert.match(await send("/update idle-wait reset"), /at most 300 s .*default/);
  assert.equal(seconds, undefined);
  const before = ch.sent.length;
  await send("/update idle-wait 10", "stranger");
  assert.equal(seconds, undefined, "non-admins cannot change it");
  assert.ok(ch.sent.length >= before);
  await harness.stop(0);
});

for (const layered of [false, true]) test(`manual edit and removal in settings.local.yaml apply live${layered ? " (settings.d)" : ""}`, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "idle-wait-live-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (layered) await mkdir(path.join(home, "settings.d"));
  const file = path.join(home, "settings.local.yaml");
  const settings = new SettingsService(file, runtimeSettingsDefaults({ updates: { idleWaitSeconds: 600 } }));
  await settings.load();
  const limit = () => settings.effective().updates?.idleWaitSeconds;
  assert.equal(limit(), 600);
  await writeFile(file, "updates:\n  idleWaitSeconds: 0\n");
  await settings.reload();
  assert.equal(limit(), 0);
  // A waiting gate picks the edit up on its next check.
  await writeFile(file, "updates:\n  idleWaitSeconds: 3600\n");
  const restarts: string[] = [];
  const gate = new IdleRestartGate({ ...fast, beforeCheck: () => settings.reload(), maxWaitMs: () => (limit() ?? 300) * 1000,
    isIdle: () => false, restart: reason => { restarts.push(reason); } });
  const done = gate.request();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(restarts, []);
  await writeFile(file, "updates:\n  idleWaitSeconds: 0\n");
  await done;
  assert.deepEqual(restarts, ["max-wait"]);
  await writeFile(file, "{}\n");
  await settings.reload();
  assert.equal(limit(), 600, "removal restores the installation value");
});
