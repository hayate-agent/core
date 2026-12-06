import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CommandContext, installCommands } from "../src/commands.js";
import { ConfigOverlays, configOverlayPlugin, validateConfigOverlayPolicy } from "../src/config-overlays.js";
import { defaultConfig } from "../src/config.js";
import { Harness } from "../src/harness.js";
import { PluginHost } from "../src/plugins.js";
import { SudoSessions, SudoStore, totp } from "../src/sudo.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

const FILE = "agent-link-outbound.json";
const BASE = { allowOperatorRelays: false, relays: [{ origin: "https://hayate.example" }], capabilities: ["projects"], projects: {} };

async function home(t: test.TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cfg-overlay-")); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, FILE), JSON.stringify(BASE));
  return dir;
}

test("installation policy validation", () => {
  validateConfigOverlayPolicy(undefined);
  validateConfigOverlayPolicy({ [FILE]: ["relays"] });
  for (const bad of [[], { "../x.json": ["a"] }, { "x.yaml": ["a"] }, { [FILE]: [] }, { [FILE]: ["a", "a"] }, { [FILE]: ["a.b"] }])
    assert.throws(() => validateConfigOverlayPolicy(bad));
  assert.throws(() => defaultConfig({ configOverlays: { [FILE]: [] } as never }), /configOverlays/);
  assert.deepEqual(defaultConfig({}).configOverlays, {});
});

test("agent overlays apply only to keys the installation allows AND a superadmin released", async t => {
  const dir = await home(t);
  const overlays = new ConfigOverlays(dir, () => ({ [FILE]: ["relays", "allowOperatorRelays"] }));
  const relays = [{ origin: "https://hayate.example" }, { origin: "https://shared.example" }];
  await assert.rejects(overlays.set(FILE, { relays }), /Not released.*\/config-overlay allow/);
  await assert.rejects(overlays.allow(FILE, ["capabilities"], "op"), /Not overlayable in this installation: capabilities/);
  await assert.rejects(overlays.allow("other.json", [], "op"), /not overlayable/);
  assert.deepEqual(await overlays.allow(FILE, ["relays"], "op"), ["relays"]);
  let changed = 0; overlays.onChange(FILE, () => { changed++; });
  await overlays.set(FILE, { relays });
  assert.equal(changed, 1);
  assert.deepEqual((await overlays.read(FILE)).relays, relays);
  await assert.rejects(overlays.set(FILE, { allowOperatorRelays: true }), /Not released/);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, FILE), "utf8")), BASE, "read-only installation file untouched");
  // Revoke: installation values apply again immediately.
  await overlays.revoke(FILE, []);
  assert.deepEqual((await overlays.read(FILE)).relays, BASE.relays);
  assert.equal(changed, 2);
});

test("an edited grant releases nothing; a narrower installation policy wins (from the next start in production)", async t => {
  const dir = await home(t);
  let policy: Record<string, string[]> = { [FILE]: ["relays", "allowOperatorRelays"] };
  const overlays = new ConfigOverlays(dir, () => policy);
  await overlays.allow(FILE, ["relays"], "op");
  await overlays.set(FILE, { relays: [] });
  const grantsFile = path.join(dir, "sudo", "config-overlay-grants.json");
  const signed = JSON.parse(await readFile(grantsFile, "utf8"));
  // Agent widens its own grant without the host key.
  await writeFile(grantsFile, JSON.stringify({ ...signed, files: { [FILE]: { ...signed.files[FILE], keys: ["relays", "allowOperatorRelays"] } } }));
  assert.deepEqual(await overlays.grants(), {}, "tampered grant is ignored entirely");
  assert.deepEqual((await overlays.read(FILE)).relays, BASE.relays);
  await writeFile(grantsFile, JSON.stringify(signed));
  assert.deepEqual((await overlays.read(FILE)).relays, []);
  policy = { [FILE]: ["allowOperatorRelays"] }; // installation withdraws "relays"
  assert.deepEqual((await overlays.read(FILE)).relays, BASE.relays);
});

test("grants live in the protected sudo directory; a revoked grant replayed elsewhere is not read", async t => {
  const dir = await home(t);
  const overlays = new ConfigOverlays(dir, () => ({ [FILE]: ["relays"] }));
  await overlays.allow(FILE, ["relays"], "op");
  const grantsFile = path.join(dir, "sudo", "config-overlay-grants.json");
  const { sudoSecretAccess } = await import("../src/sudo.js");
  const { SudoStore } = await import("../src/sudo.js");
  assert.ok(sudoSecretAccess("read", { path: grantsFile }, new SudoStore(dir, {}).protectedPaths), "agent tools cannot read or write the grants");
  const before = await readFile(grantsFile, "utf8");
  await overlays.set(FILE, { relays: [] });
  await overlays.revoke(FILE, []);
  // Replay of the earlier, validly signed grant into the agent-writable overlay directory.
  await writeFile(path.join(dir, "config-overlays", "grants.json"), before);
  assert.deepEqual(await overlays.grants(), {});
  assert.deepEqual((await overlays.read(FILE)).relays, BASE.relays);
});

test("plugin tool: status, set and show", async t => {
  const dir = await home(t);
  const overlays = new ConfigOverlays(dir, () => ({ [FILE]: ["relays"] }));
  const host = new PluginHost();
  await host.load([], { agent: "a", home: dir, cwd: dir }, [], [], [configOverlayPlugin(overlays)]);
  const tool = host.tools.get("plugin_config_overlay")!;
  assert.deepEqual(JSON.parse(await tool.execute({ action: "status" }, { sessionKey: "k" })), [{ file: FILE, overlayable: ["relays"], released: [], overlaid: [] }]);
  await assert.rejects(tool.execute({ action: "set", file: FILE, values: { relays: [] } }, { sessionKey: "k" }), /Not released/);
  await overlays.allow(FILE, [], "op");
  const result = JSON.parse(await tool.execute({ action: "set", file: FILE, values: { relays: [{ origin: "https://shared.example" }] } }, { sessionKey: "k" }));
  assert.deepEqual(result.effective.relays, [{ origin: "https://shared.example" }]);
  await host.stop();
});

async function commands(t: test.TestContext) {
  const dir = await home(t);
  const store = new SudoStore(dir, {}); await store.issue();
  const overlays = new ConfigOverlays(dir, () => ({ [FILE]: ["relays"] }));
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {} });
  harness.onStateChange = async () => {};
  const ch = new MemoryChannel(); harness.addChannel(ch);
  const ctx: CommandContext = { harness, approvals: { mode: "manual", tools: [] }, skills: () => [], reloadSkills: async () => {},
    personality: { current: undefined, available: async () => [], set: async () => {} }, admins: ["@owner:x"], agent: "agent", restart: async () => {},
    sudo: { sessions: new SudoSessions(store), configured: () => store.configured(), timezone: "UTC" }, configOverlays: overlays };
  installCommands(ctx); t.after(() => harness.stop(1000));
  let n = 0;
  const send = async (text: string, sender = "@owner:x") => {
    ch.sent.length = 0; await harness.accept({ ...msg(text, sender, "mem:room"), id: `$c${n++}` }); await harness.drained();
    return ch.sent.map(m => m.text).join("\n");
  };
  return { send, overlays, code: async () => totp((await store.read())!.secret, Math.floor(Date.now() / 30_000)) };
}

test("/config-overlay needs superadmin (an active /sudo) and authentic admin input", async t => {
  const { send, overlays, code } = await commands(t);
  assert.match(await send(`/config-overlay allow ${FILE} relays`), /core function/);
  assert.deepEqual(await overlays.grants(), {});
  assert.match(await send(`/config-overlay allow ${FILE}`, "@intruder:x"), /admin only/);
  assert.match(await send(`/sudo ${await code()}`), /Superadmin mode active/);
  assert.match(await send("/config-overlay status"), /overlayable relays; released -/);
  assert.match(await send(`/config-overlay allow ${FILE} capabilities`), /Not overlayable in this installation/);
  assert.match(await send(`/config-overlay allow ${FILE} relays`), /released for agent overlay: relays/);
  assert.deepEqual((await overlays.grants())[FILE]?.keys, ["relays"]);
  assert.match(await send(`/config-overlay revoke ${FILE}`), /no longer overlayable/);
  assert.deepEqual(await overlays.grants(), {});
});

test("after a pod restart (Kubernetes fsGroup adds group bits) the grant still applies; a world-readable key grants nothing but never throws", async t => {
  const dir = await home(t);
  const overlays = new ConfigOverlays(dir, () => ({ [FILE]: ["relays"] }));
  const relays = [{ origin: "https://hayate.example" }, { origin: "https://shared.example" }];
  await overlays.allow(FILE, ["relays"], "op");
  await overlays.set(FILE, { relays });
  // What fsGroup does to every file of the volume on each pod start.
  const key = overlays.keyFile;
  await chmod(key, 0o660); await chmod(path.join(dir, "sudo", "config-overlay-grants.json"), 0o660);
  const restarted = new ConfigOverlays(dir, () => ({ [FILE]: ["relays"] }));
  assert.deepEqual((await restarted.read(FILE)).relays, relays, "the released overlay survives the restart");
  assert.equal((await stat(key)).mode & 0o777, 0o600, "the key is tightened again");
  // World access is never accepted: base configuration only, and reading never fails (plugins must start).
  await chmod(key, 0o664);
  assert.deepEqual((await restarted.read(FILE)).relays, BASE.relays);
});

test("a change listener inside a transaction cannot bypass the overlay queue, now or later", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "overlays-tx-")); t.after(() => rm(home, { recursive: true, force: true }));
  const overlays = new ConfigOverlays(home, () => ({ "x.json": ["a", "b"] }));
  await overlays.allow("x.json", ["a", "b"], "op");
  let settled = 0;
  overlays.setSettlement(async () => { settled++; });
  const order: string[] = [];
  let late: Promise<unknown> | undefined;
  const off = overlays.onChange("x.json", () => { late ??= (async () => { await new Promise(r => setTimeout(r, 5)); await overlays.set("x.json", { b: 1 }); order.push("listener-set-done"); })(); });
  await overlays.transaction(async () => {
    await overlays.set("x.json", { a: 1 }); // emits inside the hold
    await new Promise(r => setTimeout(r, 30));
    order.push("tx-end");
  });
  off();
  await late;
  assert.deepEqual(order, ["tx-end", "listener-set-done"], "the listener's change waited for the transaction");
  assert.equal(settled, 1, "and settled pending work first like any outside mutation");
});
