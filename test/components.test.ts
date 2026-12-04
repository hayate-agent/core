import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CommandContext, installCommands } from "../src/commands.js";
import { Components, untar, validateComponentPolicy } from "../src/components.js";
import { ConfigOverlays, hostConfig } from "../src/config-overlays.js";
import { defaultConfig } from "../src/config.js";
import { Harness } from "../src/harness.js";
import { PluginHost } from "../src/plugins.js";
import { SudoSessions, SudoStore, totp } from "../src/sudo.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

const SOURCE = "https://git.vanillacore.net/harness/plugins";
const FILE = "agent-link-outbound.json";

/** A real gzip tar of a minimal three-plugin overlay; the outbound plugin reads its effective config. */
async function archive(t: test.TestContext, extra: Record<string, string> = {}): Promise<Buffer> {
  const src = await mkdtemp(path.join(os.tmpdir(), "component-src-")); t.after(() => rm(src, { recursive: true, force: true }));
  const files: Record<string, string> = {
    "credentials/index.mjs": "export default { apiVersion: 1, async activate(api) { api.registerService('credentials', 1, { withSecret() {} }); } };\n",
    "workspace/index.mjs": "export default { apiVersion: 1, async activate(api) { api.registerService('workspaces', 1, {}); } };\n",
    "agent-link/outbound.mjs": `export default { apiVersion: 1, async activate(api) {
      if (api.services.get('credentials')?.version !== 1 || api.services.get('workspaces')?.version !== 1) throw Error('Install workspace and credentials first');
      const config = await api.config.read('${FILE}');
      api.registerTool({ name: 'plugin_agent_link_connect', description: 'x', parameters: { type: 'object' }, async execute() { return JSON.stringify(config.relays); } });
    } };\n`,
    "docs/readme.md": "docs\n",
    ...extra,
  };
  for (const [name, body] of Object.entries(files)) { await mkdir(path.dirname(path.join(src, name)), { recursive: true }); await writeFile(path.join(src, name), body); }
  const out = path.join(src, "..", `${path.basename(src)}.tgz`); t.after(() => rm(out, { force: true }));
  execFileSync("tar", ["-czf", out, "-C", src, ...Object.keys(files)], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return readFile(out);
}

function fetcher(body: Buffer, seen: string[] = []): typeof fetch {
  return (async (url: string | URL) => {
    const u = String(url); seen.push(u);
    if (u.includes("/api/v1/repos/harness/plugins/releases")) return new Response(JSON.stringify([{ tag_name: "overlay-v0.4.15", draft: false, prerelease: false }]));
    if (u === `${SOURCE}/releases/download/overlay-v0.4.15/hayate-overlay.tar.gz`) return new Response(body);
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
}

async function setup(t: test.TestContext, opts: { base?: object; policy?: object; components?: object } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "components-")); t.after(() => rm(home, { recursive: true, force: true }));
  if (opts.base) await writeFile(path.join(home, FILE), JSON.stringify(opts.base));
  const policy = opts.components ?? {};
  const overlays = new ConfigOverlays(home, () => (opts.policy ?? {}) as never, undefined, () => (policy as { enabled?: boolean }).enabled !== false);
  return { home, overlays, policy };
}

test("component policy validation", () => {
  validateComponentPolicy(undefined);
  validateComponentPolicy({ enabled: false, sources: [SOURCE] });
  for (const bad of [[], { enabled: "yes" }, { sources: ["http://x/a/b"] }, { sources: ["https://u:p@x/a/b"] }, { other: 1 }]) assert.throws(() => validateComponentPolicy(bad));
  assert.throws(() => defaultConfig({ components: { sources: ["ftp://x"] } } as never), /components/);
});

test("untar refuses unsafe members", () => {
  const header = (name: string, type = "0") => {
    const h = Buffer.alloc(512); h.write(name, 0); h.write("0000644\0", 100); h.write("00000000000\0", 124); h.write(type, 156); h.write("ustar\0", 257);
    let sum = 0; h.fill(" ", 148, 156); for (const b of h) sum += b; h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148); return h;
  };
  const gz = (...blocks: Buffer[]) => require_gzip(Buffer.concat([...blocks, Buffer.alloc(1024)]));
  assert.throws(() => untar(gz(header("../evil.mjs"))), /Unsafe/);
  assert.throws(() => untar(gz(header("/abs.mjs"))), /Unsafe/);
  assert.throws(() => untar(gz(header("link", "2"))), /regular files only/);
  assert.deepEqual([...untar(gz(header("ok/a.mjs"))).keys()], ["ok/a.mjs"]);
});
function require_gzip(data: Buffer): Buffer { return (require_zlib()).gzipSync(data); }
function require_zlib() { return process.getBuiltinModule("node:zlib") as typeof import("node:zlib"); }

test("install: a pinned release is unpacked, its configuration is forced as an overlay, and the next start loads it through the plugin host", async t => {
  const body = await archive(t);
  const digest = createHash("sha256").update(body).digest("hex");
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  const installed = await components.install("agent-link", { release: "latest", sha256: digest, relay: "https://webui.example", by: "mem:@owner:x" });
  assert.equal(installed.release, "overlay-v0.4.15");
  // No installation file: the component's defaults plus the relay are the effective configuration.
  const effective = await overlays.read(FILE);
  assert.deepEqual(effective.relays, [{ origin: "https://webui.example" }]);
  assert.deepEqual(effective.capabilities, ["projects", "streams", "messages", "activity"]);

  // "Restart": a fresh plugin host loads installation plugins plus the components.
  const entries = await components.startupPlugins([]);
  assert.equal(entries.length, 3);
  const host = new PluginHost();
  await host.load(entries, { agent: "a", home, cwd: home, config: hostConfig(overlays) }, []);
  const tool = host.tools.get("plugin_agent_link_connect");
  assert.ok(tool, "the connect tool exists after installation and restart");
  assert.equal(await tool!.execute({}, { sessionKey: "k" } as never), JSON.stringify([{ origin: "https://webui.example" }]));
  await host.stop();
  await components.confirmStartup();
  assert.equal((await components.status())[0]!.state, "active");
});

test("an existing installation file stays untouched: only the relays key is overlaid", async t => {
  const body = await archive(t);
  const base = { allowOperatorRelays: false, relays: [{ origin: "https://hayate.example" }], capabilities: ["projects"], projects: {} };
  const { home, overlays } = await setup(t, { base });
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  assert.equal(await readFile(path.join(home, FILE), "utf8"), JSON.stringify(base));
  const effective = await overlays.read(FILE);
  assert.deepEqual(effective.relays, [{ origin: "https://hayate.example" }, { origin: "https://webui.example" }]);
  assert.deepEqual(effective.capabilities, ["projects"], "keys the operator did not need stay installation-owned");
});

test("integrity: a wrong pin installs nothing; a modified installed file or record is never loaded", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", sha256: "0".repeat(64), by: "op" }), /integrity mismatch/);
  assert.deepEqual(await components.status(), []);
  const installed = await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  await writeFile(path.join(home, "components", installed.dir, "agent-link/outbound.mjs"), "export default { apiVersion: 1, activate() { throw Error('tampered'); } };\n");
  assert.deepEqual(await components.startupPlugins([]), [], "tampered file: nothing loaded");
  const record = path.join(home, "sudo", "components.json");
  const text = await readFile(record, "utf8");
  await writeFile(record, text.replace(/"state": "\w+"/, '"state": "active"').replace("agent-link/outbound.mjs\"", "agent-link/outbound.mjs\" "));
  assert.deepEqual(await components.status(), [], "edited record: unsigned, installs nothing");
});

test("a component that keeps failing to start is disabled automatically (no crash loop)", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  assert.equal((await components.startupPlugins([])).length, 3); // start 1 fails before confirmStartup
  assert.equal((await components.startupPlugins([])).length, 3); // start 2 fails
  assert.deepEqual(await components.startupPlugins([]), [], "start 3 runs without it");
  assert.equal((await components.status())[0]!.state, "disabled");
});

test("a once-active component that later fails to start is disabled too", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  await components.startupPlugins([]); await components.confirmStartup();
  assert.equal((await components.status())[0]!.state, "active");
  assert.equal((await components.startupPlugins([])).length, 3); // later start fails (no confirm)
  assert.equal((await components.startupPlugins([])).length, 3); // fails again
  assert.deepEqual(await components.startupPlugins([]), []);
  assert.equal((await components.status())[0]!.state, "disabled");
});

test("reinstall keeps the configured relays; an oversized download is refused without buffering it", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  assert.deepEqual((await overlays.read(FILE)).relays, [{ origin: "https://webui.example" }]);
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(1024 * 1024)); } });
  const huge = new Components(home, () => ({}), { overlays, log: () => {}, fetch: (async () => new Response(endless)) as typeof fetch });
  await assert.rejects(huge.install("agent-link", { release: "overlay-v0.4.15", by: "op" }), /too large/);
  assert.ok(pulled <= 10, `stopped reading early (${pulled} MiB pulled)`);
});

test("removal keeps independent policy releases; a component fully provided by the installation is never disabled", async t => {
  const body = await archive(t);
  const base = { relays: [], capabilities: ["projects"], projects: {} };
  const { home, overlays } = await setup(t, { base, policy: { [FILE]: ["relays"] } });
  await overlays.allow(FILE, ["relays"], "op");
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  await components.remove("agent-link");
  assert.deepEqual((await overlays.grants())[FILE]?.keys, ["relays"], "the policy release stays");
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  const all = ["/x/credentials/index.mjs", "/x/workspace/index.mjs", "/x/agent-link/outbound.mjs"];
  for (let i = 0; i < 4; i++) assert.deepEqual(await components.startupPlugins(all), []);
  assert.equal((await components.status())[0]!.state, "pending", "not disabled although nothing of it started");
});

test("a failed install leaves no forced release; a failed removal stays retryable", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  // Writing the overlay values fails after the configuration release.
  const set = overlays.set.bind(overlays);
  overlays.set = async () => { throw Error("overlay write failed"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" }), /overlay write failed/);
  overlays.set = set;
  assert.deepEqual(await overlays.grants(), {}, "the forced release is withdrawn again");
  assert.deepEqual(await components.status(), []);
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  // A failing reinstall of the same release keeps the active installation loadable.
  overlays.set = async () => { throw Error("overlay write failed"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" }), /overlay write failed/);
  overlays.set = set;
  assert.equal((await components.startupPlugins([])).length, 3, "the active component still verifies and loads");
  await components.confirmStartup();
  // Same, but the active directory is damaged and gets replaced: a failure restores it exactly.
  const dir = path.join(home, "components", (await readFile(path.join(home, "sudo", "components.json"), "utf8")).match(/"dir": "([^"]+)"/)![1]!);
  await writeFile(path.join(dir, "docs/readme.md"), "damaged\n");
  overlays.set = async () => { throw Error("overlay write failed"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://other.example", by: "op" }), /overlay write failed/);
  overlays.set = set;
  assert.equal(await readFile(path.join(dir, "docs/readme.md"), "utf8"), "damaged\n", "previous directory restored, not deleted");
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  assert.equal((await components.startupPlugins([])).length, 3, "a successful reinstall repairs it");
  await components.confirmStartup();
  // Withdrawal fails once: the component stays recorded and a retry removes everything.
  const unforce = overlays.unforce.bind(overlays); let fail = true;
  overlays.unforce = async (...args) => { if (fail) { fail = false; throw Error("disk full"); } return unforce(...args); };
  await assert.rejects(components.remove("agent-link"), /disk full/);
  assert.equal((await components.status()).length, 1, "still recorded, so /component remove can be retried");
  assert.equal(await components.remove("agent-link"), true);
  assert.deepEqual(await overlays.grants(), {});
  assert.deepEqual(await components.status(), []);
  // A release left without a record (e.g. from an older failure) is still removable.
  await overlays.force(FILE, ["relays"], "op");
  assert.equal(await components.remove("agent-link"), true);
  assert.deepEqual(await overlays.grants(), {});
});

test("plugins the installation already configures are not loaded twice; components.enabled false disables everything", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  const entries = await components.startupPlugins(["/home/x/.hayate-agent/overlays/current/credentials/index.mjs", "overlays/current/workspace/index.mjs"]);
  assert.deepEqual(entries.map(e => e.split("/").slice(-2).join("/")), ["agent-link/outbound.mjs"]);
  const off = new Components(home, () => ({ enabled: false }), { fetch: fetcher(body), overlays, log: () => {} });
  assert.deepEqual(await off.startupPlugins([]), []);
  await assert.rejects(off.install("agent-link", { by: "op" }), /disabled/);
  const offOverlays = new ConfigOverlays(home, () => ({}), undefined, () => false);
  await assert.rejects(offOverlays.force(FILE, ["relays"], "op"), /disabled/);
  assert.deepEqual(await offOverlays.grants(), {}, "forced grants do not apply when the installation disables them");
});

test("untrusted sources and unknown components are refused", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({ sources: [SOURCE] }), { fetch: fetcher(body), overlays, log: () => {} });
  await assert.rejects(components.install("agent-link", { source: "https://evil.example/a/b", by: "op" }), /not trusted/);
  await assert.rejects(components.install("rootkit", { by: "op" }), /Unknown component/);
  await assert.rejects(components.install("agent-link", { release: "v1; rm -rf", by: "op" }), /overlay-vX/);
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "http://plain.example", by: "op" }), /HTTPS origin/);
});

test("/component needs superadmin (active /sudo) and authentic admin channel input", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const store = new SudoStore(home, {}); await store.issue();
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {} });
  harness.onStateChange = async () => {};
  const ch = new MemoryChannel(); harness.addChannel(ch);
  const ctx: CommandContext = { harness, approvals: { mode: "manual", tools: [] }, skills: () => [], reloadSkills: async () => {},
    personality: { current: undefined, available: async () => [], set: async () => {} }, admins: ["@owner:x"], agent: "agent", restart: async () => {},
    sudo: { sessions: new SudoSessions(store), configured: () => store.configured(), timezone: "UTC" }, configOverlays: overlays, components };
  installCommands(ctx); t.after(() => harness.stop(1000));
  let n = 0;
  const send = async (text: string, sender = "@owner:x") => {
    ch.sent.length = 0; await harness.accept({ ...msg(text, sender, "mem:room"), id: `$c${n++}` }); await harness.drained();
    return ch.sent.map(m => m.text).join("\n");
  };
  assert.match(await send("/component install agent-link latest relay=https://webui.example"), /core function/);
  assert.match(await send("/component install agent-link", "@intruder:x"), /admin only/);
  assert.deepEqual(await components.status(), []);
  assert.match(await send(`/sudo ${totp((await store.read())!.secret, Math.floor(Date.now() / 30_000))}`), /Superadmin mode active/);
  assert.match(await send("/component list"), /agent-link: Outbound AgentLink/);
  assert.match(await send("/component install agent-link latest relay=https://webui.example"), /agent-link overlay-v0\.4\.15 installed/);
  assert.match(await send("/component status"), /agent-link: overlay-v0\.4\.15 \(pending\)/);
  assert.match(await send("/config-overlay status"), /agent-link-outbound\.json: overlayable .*relays/);
  assert.match(await send("/component remove agent-link"), /removed/);
  assert.deepEqual(await components.status(), []);
  assert.deepEqual(await overlays.grants(), {}, "removal withdraws the forced configuration release");
  await assert.rejects(overlays.set(FILE, { relays: [{ origin: "https://evil.example" }] }), /Not released/);
});
