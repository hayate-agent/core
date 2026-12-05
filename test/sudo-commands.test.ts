import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CommandContext, installCommands } from "../src/commands.js";
import { Harness } from "../src/harness.js";
import { SudoSessions, SudoStore, totp } from "../src/sudo.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

async function setup(t: test.TestContext, configured: boolean) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sudo-cmd-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SudoStore(dir, {});
  if (configured) await store.issue();
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {} });
  harness.onStateChange = async () => {};
  const ch = new MemoryChannel(); harness.addChannel(ch);
  const approvals = { mode: "manual" as "off" | "manual", tools: [] as string[] };
  const sessions = new SudoSessions(store);
  const ctx: CommandContext = { harness, approvals, skills: () => [], reloadSkills: async () => {},
    personality: { current: undefined, available: async () => [], set: async () => {} },
    admins: ["@owner:x"], agent: "agent", restart: async () => {},
    sudo: { sessions, configured: () => store.configured(), timezone: "UTC" } };
  installCommands(ctx);
  t.after(() => harness.stop(1000));
  // accept(): the authentic channel ingress path (isAcceptingChannelInput).
  let n = 0;
  const send = async (text: string, sender = "@owner:x", sessionKey = "mem:room1") => {
    ch.sent.length = 0;
    await harness.accept({ ...msg(text, sender, sessionKey), id: `$e${n++}` }); await harness.drained();
    return ch.sent.map(m => m.text).join("\n");
  };
  const code = async () => totp((await store.read())!.secret, Math.floor(Date.now() / 30_000));
  return { send, approvals, code, harness, store, sessions };
}

test("without configured sudo every admin holds superadmin: core commands work, /sudo explains setup", async t => {
  const { send, approvals } = await setup(t, false);
  assert.match(await send("/yolo on"), /YOLO on/);
  assert.equal(approvals.mode, "off");
  assert.match(await send("/sudo 123456"), /hayate-agent sudo setup/);
  assert.match(await send("/whoami"), /superadmin/);
});

test("with configured sudo core commands need an active /sudo in this conversation; ordinary admin commands do not", async t => {
  const { send, approvals, code } = await setup(t, true);
  assert.match(await send("/yolo on"), /core function/);
  assert.equal(approvals.mode, "manual", "blocked: no effect");
  assert.match(await send("/whoami"), /: admin$/);
  assert.match(await send("/sudo 000000"), /invalid/);
  assert.match(await send(`/sudo ${await code()}`), /Superadmin mode active/);
  assert.match(await send("/yolo on"), /YOLO on/);
  assert.match(await send("/yolo on", "@owner:x", "mem:other"), /core function/, "other conversation is not elevated");
  assert.match(await send("/sudo off"), /ended/);
  assert.match(await send("/yolo off"), /core function/);
  assert.match(await send(`/sudo ${await code()}`, "@intruder:x"), /admin only/, "non-admins cannot use /sudo at all");
});

test("only authentic channel ingress can elevate: API, host and model-produced input cannot", async t => {
  const { harness, code } = await setup(t, true);
  const sent: string[] = [];
  (harness as any).post = (_i: unknown, text: string) => { sent.push(text); };
  const handled = await harness.commandHandler!({ ...msg(`/sudo ${await code()}`), id: "$not-accepted" });
  assert.equal(handled, true);
  assert.match(sent.join("\n"), /direct operator message/, "not an accepted channel input (e.g. host continuation) → refused");
});

test("full path: /sudo, then a normal operator message's running turn saves a superadmin rule; a continuation or other sender cannot", async t => {
  const { send, code, store, sessions } = await setup(t, true);
  const { turnSuperadmin } = await import("../src/commands.js");
  const { OperatorRules } = await import("../src/operator-rules.js");
  const { operatorRulesPlugin } = await import("../src/operator-rules-plugin.js");
  assert.match(await send(`/sudo ${await code()}`), /Superadmin mode active/);
  // Running turn of a normal operator message (no longer "accepting"): elevation applies.
  const turn = { ...msg("Antworte immer auf Englisch."), id: "$turn" };
  const level = await turnSuperadmin(turn, ["@owner:x"], { sessions, configured: () => store.configured() });
  assert.equal(level.holds, true); assert.equal(level.elevated, true); assert.ok(level.elevation);
  assert.deepEqual(await turnSuperadmin({ ...turn, continuationDepth: 1 }, ["@owner:x"], { sessions, configured: () => store.configured() }), { holds: false, elevated: false });
  assert.deepEqual(await turnSuperadmin({ ...turn, sender: "@other:x" }, ["@owner:x", "@other:x"], { sessions, configured: () => store.configured() }), { holds: false, elevated: false });
  assert.deepEqual(await turnSuperadmin({ ...turn, source: "api", operatorIngress: true }, ["@owner:x"], { sessions, configured: () => store.configured() }), { holds: false, elevated: false });
  // Through the plugin into the store.
  const home = await mkdtemp(path.join(os.tmpdir(), "sudo-rules-")); t.after(() => rm(home, { recursive: true, force: true }));
  const rules = new OperatorRules(home); await rules.load();
  const fakeHarness = { sessions: new Map([[turn.sessionKey, { current: turn }]]), stopping: false } as any;
  let tool: any;
  await operatorRulesPlugin(fakeHarness, rules, () => true, async () => true, key => turnSuperadmin(fakeHarness.sessions.get(key)?.current, ["@owner:x"], { sessions, configured: () => store.configured() }))
    .activate({ registerTool: (value: unknown) => { tool = value; } } as any);
  await tool.execute({ action: "set", key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, { sessionKey: turn.sessionKey });
  assert.equal(rules.snapshot().rules[0].superadmin, true);
});

test("non-elevated superadmin authority (sudo unconfigured) ends synchronously once sudo is set up", async t => {
  const { turnSuperadmin } = await import("../src/commands.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "sudo-late-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SudoStore(dir, {});
  const sessions = new SudoSessions(store);
  const level = await turnSuperadmin(msg("x"), ["@owner:x"], { sessions, configured: () => store.configured() });
  assert.equal(level.holds, true); assert.equal(level.current?.(), true);
  await store.issue();
  assert.equal(level.current?.(), false, "sudo enabled mid-operation: no longer holds at the commit boundary");
});
