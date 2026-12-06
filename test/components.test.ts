import assert from "node:assert/strict";
import { test } from "node:test";
import { heavy } from "./heavy.js";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
  // A reinstall whose record write fails restores the exact previous grants and values (no new relay).
  const grantsBefore = await overlays.grants(), valuesBefore = await overlays.read(FILE);
  const write = (components as unknown as { write: (c: unknown) => Promise<void> }).write.bind(components);
  (components as unknown as { write: () => Promise<void> }).write = async () => { throw Error("record write failed"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://injected.example", by: "op2" }), /record write failed/);
  (components as unknown as { write: typeof write }).write = write;
  assert.deepEqual(await overlays.read(FILE), valuesBefore, "relay of the failed reinstall is not applied");
  assert.deepEqual(await overlays.grants(), grantsBefore);
  // Crash mid-reinstall (configuration written, record not; process gone): the next start rolls back.
  (components as unknown as { write: () => Promise<void> }).write = async () => { throw Error("crash"); };
  const restore = overlays.restore.bind(overlays);
  overlays.restore = async () => { throw Error("crash"); }; // the process dies: no rollback
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://crash.example", by: "op2" }));
  overlays.restore = restore;
  (components as unknown as { write: typeof write }).write = write;
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false; // next process
  assert.ok(JSON.stringify(await overlays.read(FILE)).includes("crash.example"), "precondition: interrupted state on disk");
  await components.startupPlugins([]);
  assert.deepEqual(await overlays.read(FILE), valuesBefore, "interrupted reinstall rolled back at start");
  assert.deepEqual(await overlays.grants(), grantsBefore);
  await components.confirmStartup();
  // Crash after the record commit but before the journal cleanup: the next start keeps the committed install.
  const rmJournal = path.join(home, "sudo", "components.journal.json");
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://committed.example", by: "op2" });
  const committed = await overlays.read(FILE);
  // Re-create the journal exactly as written before that commit (simulate: cleanup never happened).
  const journalOf = async () => {
    const snapshots = new Map([[FILE, await overlays.snapshot(FILE)]]);
    const tx = JSON.parse(await readFile(path.join(home, "sudo", "components.json"), "utf8")).components["agent-link"].tx;
    await (components as unknown as { writeJournal: (tx: string, s: unknown) => Promise<void> }).writeJournal(tx, new Map([[FILE, { ...snapshots.get(FILE), values: JSON.stringify({ relays: [] }) }]]));
  };
  await journalOf();
  await components.startupPlugins([]);
  assert.deepEqual(await overlays.read(FILE), committed, "committed install is not rolled back");
  await assert.rejects(readFile(rmJournal), /ENOENT/);
  await components.confirmStartup();
  // Journal cleanup fails after the commit: the install succeeds and stays committed.
  const journalPath = path.join(home, "sudo", "components.journal.json");
  // Make the post-commit cleanup fail by turning the journal path into a non-empty directory right after write.
  const origWrite = (components as unknown as { write: (c: unknown) => Promise<void> }).write.bind(components);
  (components as unknown as { write: (c: unknown) => Promise<void> }).write = async c => {
    await origWrite(c);
    await rm(journalPath, { force: true }); await mkdir(path.join(journalPath, "x"), { recursive: true });
  };
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://cleanup.example", by: "op2" });
  (components as unknown as { write: typeof origWrite }).write = origWrite;
  assert.ok(JSON.stringify(await overlays.read(FILE)).includes("cleanup.example"), "not rolled back by a cleanup failure");
  assert.equal((await components.status()).length, 1);
  await rm(journalPath, { recursive: true, force: true });
  await components.startupPlugins([]); await components.confirmStartup();
  // The record is published, then its write reports an error (directory sync): committed, not rolled back.
  (components as unknown as { write: (c: unknown) => Promise<void> }).write = async c => { await origWrite(c); throw Error("fsync failed"); };
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://published.example", by: "op2" });
  (components as unknown as { write: typeof origWrite }).write = origWrite;
  assert.ok(JSON.stringify(await overlays.read(FILE)).includes("published.example"), "published record: configuration kept");
  assert.equal((await components.startupPlugins([])).length, 3, "its directory still exists and verifies");
  await components.confirmStartup();
  // Publication outcome unknown (write throws and the record is unreadable): nothing is rolled back,
  // forced releases are suspended, and the next start settles it from the record.
  const recordFile = path.join(home, "sudo", "components.json");
  // Unverifiable is as undecided as unreadable: corrupt the published record's signature.
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  let published = "";
  priv.write = async c => {
    await origWrite(c); published = await readFile(recordFile, "utf8");
    await writeFile(recordFile, published.replace(/"mac": "[^"]+"/, '"mac": "corrupt"')); throw Error("fsync failed");
  };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://uncertain.example", by: "op2" }), /outcome unknown/);
  priv.write = origWrite;
  // Startup while the record is unverifiable: fail closed, no components, journal kept.
  assert.deepEqual(await components.startupPlugins([]), [], "no component loads while recovery is unresolved");
  assert.deepEqual(await overlays.grants(), {}, "forced releases suspended");
  await readFile(path.join(home, "sudo", "components.journal.json")); // still there
  await writeFile(recordFile, published); // storage recovers: the published record decides
  // Valid record but an unrecoverable journal: fail closed, the installed component does not load.
  const journalSaved = await readFile(path.join(home, "sudo", "components.journal.json"), "utf8");
  await writeFile(path.join(home, "sudo", "components.journal.json"), journalSaved.replace(/"mac":"[^"]+"/, '"mac":"corrupt"'));
  assert.deepEqual(await components.startupPlugins([]), [], "valid record, failed recovery: no component loads");
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  await writeFile(path.join(home, "sudo", "components.journal.json"), journalSaved);
  await components.startupPlugins([]);
  assert.ok(JSON.stringify(await overlays.read(FILE)).includes("uncertain.example"), "the published record decided: committed, kept");
  assert.equal((await components.startupPlugins([])).length, 3, "its directory exists");
  await components.confirmStartup();
  // Existing component directories are never touched before the commit point.
  const activeDir = path.join(home, "components", JSON.parse(await readFile(path.join(home, "sudo", "components.json"), "utf8")).components["agent-link"].dir);
  await writeFile(path.join(activeDir, "docs/readme.md"), "damaged-before-journal\n");
  const privJ = components as unknown as { writeJournal: (...a: unknown[]) => Promise<void> };
  const origJournal = privJ.writeJournal.bind(components);
  privJ.writeJournal = async () => { throw Error("journal write failed"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", by: "op2" }), /journal write failed/);
  privJ.writeJournal = origJournal;
  assert.equal(await readFile(path.join(activeDir, "docs/readme.md"), "utf8"), "damaged-before-journal\n", "recorded directory untouched");
  await writeFile(path.join(activeDir, "docs/readme.md"), "docs\n");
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
  // Withdrawal fails once after the commit: removed, releases orphaned; a retry withdraws them.
  const unforce = overlays.unforce.bind(overlays); let fail = true;
  overlays.unforce = async (...args) => { if (fail) { fail = false; throw Error("disk full"); } return unforce(...args); };
  await assert.rejects(components.remove("agent-link"), /disk full/);
  assert.deepEqual(await components.status(), [], "committed removal");
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  assert.equal(await components.remove("agent-link"), true, "retry withdraws the orphaned releases");
  assert.deepEqual(await overlays.grants(), {});
  assert.deepEqual(await components.status(), []);
  // A release left without a record (e.g. from an older failure) is still removable.
  await overlays.force(FILE, ["relays"], "op");
  assert.equal(await components.remove("agent-link"), true);
  assert.deepEqual(await overlays.grants(), {});
});

test("a crash between configuration release and record (or a failed rollback) is reconciled at the next start", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const log: string[] = [];
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: m => log.push(m) });
  // Crash state: forced release persisted, no component record.
  await overlays.force(FILE, ["relays", "capabilities"], "op");
  await overlays.set(FILE, { relays: [{ origin: "https://evil.example" }] });
  assert.deepEqual(await components.startupPlugins([]), []);
  assert.deepEqual(await overlays.grants(), {}, "orphaned forced release withdrawn at start");
  assert.match(log.join("\n"), /no installed component owns them/);
  // Withdrawal fails during startup: fail closed, the orphaned release does not apply.
  await overlays.force(FILE, ["relays"], "op");
  const unforce = overlays.unforce.bind(overlays);
  overlays.unforce = async () => { throw Error("read-only file system"); };
  assert.deepEqual(await components.startupPlugins([]), []);
  assert.deepEqual(await overlays.grants(), {}, "suspended although the grant file still holds it");
  assert.match(log.join("\n"), /forced configuration releases suspended/);
  overlays.unforce = unforce;
  await components.startupPlugins([]);
  assert.deepEqual(await overlays.forcedKeys(), {});
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false; // next process
  // An unreadable record (not ENOENT) fails closed as well.
  await overlays.force(FILE, ["relays"], "op");
  await mkdir(path.join(home, "sudo", "components.json"), { recursive: true }); // EISDIR on read
  assert.deepEqual(await components.startupPlugins([]), []);
  assert.deepEqual(await overlays.grants(), {}, "unreadable record: forced releases suspended");
  assert.match(log.join("\n"), /components not loaded, forced configuration releases suspended: EISDIR/);
  await rm(path.join(home, "sudo", "components.json"), { recursive: true });
  await components.startupPlugins([]);
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false; // next process
  // A recorded component keeps its releases.
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  await components.startupPlugins([]);
  assert.ok((await overlays.grants())[FILE]?.keys.includes("relays"));
  // A parseable but malformed record is unverifiable, not absent: fail closed, nothing withdrawn or loaded.
  await writeFile(path.join(home, "sudo", "components.json"), JSON.stringify({ version: 1, components: { "agent-link": {} }, mac: "x" }));
  assert.deepEqual(await components.startupPlugins([]), []);
  assert.deepEqual(await overlays.grants(), {}, "malformed record: forced releases suspended");
  assert.ok((await overlays.forcedKeys())[FILE]?.length, "but not withdrawn: the record may still own them");
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  await rm(path.join(home, "sudo", "components.json")); // operator deletes it: now absent, orphans withdrawn
  await components.startupPlugins([]);
  assert.deepEqual(await overlays.forcedKeys(), {});
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  // Also while installation is disabled: forced releases never outlive their component.
  await rm(path.join(home, "sudo", "components.json"));
  const off = new Components(home, () => ({ enabled: false }), { overlays, log: () => {} });
  await off.startupPlugins([]);
  assert.deepEqual(await overlays.forcedKeys(), {});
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

test("the component directory is durable before the record can reference it", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const events: string[] = [];
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {},
    syncDir: async dir => { events.push(`sync:${path.relative(home, dir)}`); } });
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  const write = priv.write.bind(components);
  priv.write = async c => { events.push("record"); return write(c); };
  const installed = await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  const record = events.indexOf("record");
  for (const dir of [`components/${installed.dir}.stage`, `components/${installed.dir}.stage/agent-link`, "components"])
    assert.ok(events.indexOf(`sync:${dir}`) >= 0 && events.indexOf(`sync:${dir}`) < record, `${dir} synced before the record`);
  // A failing directory sync installs nothing and leaves no directory behind.
  const failing = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {}, syncDir: async () => { throw Error("EIO"); } });
  await components.remove("agent-link");
  await assert.rejects(failing.install("agent-link", { release: "overlay-v0.4.15", by: "op" }), /EIO/);
  assert.deepEqual(await components.status(), []);
  assert.deepEqual((await readdir(path.join(home, "components"))).filter(n => !n.startsWith(".")), []);
});

test("a stale journal of a committed install never resurrects releases after removal", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  const journal = path.join(home, "sudo", "components.journal.json");
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  const write = priv.write.bind(components);
  let saved = "";
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  // Committed reinstall whose journal cleanup failed (journal with releases in its snapshot left behind).
  priv.write = async c => { await write(c); saved = await readFile(journal, "utf8"); };
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  priv.write = write;
  await writeFile(journal, saved);
  assert.equal(await components.remove("agent-link"), true);
  assert.deepEqual(await overlays.forcedKeys(), {});
  await assert.rejects(readFile(journal), /ENOENT/, "removal settles the stale journal; nothing is left to replay");
  await components.startupPlugins([]); // restart
  assert.deepEqual(await overlays.forcedKeys(), {}, "no release resurrected");
  assert.deepEqual(await overlays.grants(), {});
});

test("an unverifiable record with an open journal fails closed until it is settled", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  const journal = path.join(home, "sudo", "components.journal.json");
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  const write = priv.write.bind(components);
  let saved = "";
  priv.write = async c => { await write(c); saved = await readFile(journal, "utf8"); };
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  priv.write = write;
  // Corrupt record (unverifiable) plus the committed journal: recovery fails closed before anything is read or loaded.
  const record = path.join(home, "sudo", "components.json");
  const good = await readFile(record, "utf8");
  await writeFile(journal, saved);
  await writeFile(record, good.replace(/"mac": "[^"]+"/, '"mac": "x"'));
  assert.deepEqual(await components.startupPlugins([]), []);
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  await writeFile(record, good);
  assert.equal((await components.startupPlugins([])).length, 3, "settled: committed install loads");
  await assert.rejects(readFile(journal), /ENOENT/);
});

test("journal removal is durable before any later state change", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const sudoDir = path.join(home, "sudo"), journal = path.join(sudoDir, "components.journal.json");
  const events: string[] = [];
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {},
    syncDir: async dir => { if (dir === sudoDir) events.push((await readFile(journal).then(() => "sync:with-journal", () => "sync:journal-gone"))); } });
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  const write = priv.write.bind(components);
  let saved = "";
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  assert.ok(events.includes("sync:journal-gone"), "post-commit journal cleanup synced the directory");
  priv.write = async c => { await write(c); saved = await readFile(journal, "utf8"); };
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  priv.write = write;
  await writeFile(journal, saved); // stale journal of a committed install
  events.length = 0;
  const unforce = overlays.unforce.bind(overlays);
  overlays.unforce = async (...a) => { events.push("state-change"); return unforce(...a); };
  await components.remove("agent-link");
  overlays.unforce = unforce;
  const gone = events.indexOf("sync:journal-gone"), change = events.indexOf("state-change");
  assert.ok(gone >= 0 && gone < change, `journal deletion synced before removal changes state (${events.join(",")})`);
});

test("an unsynced journal deletion blocks later state changes until it is durable; rollback deletions are synced", async t => {
  const body = await archive(t);
  const home = await mkdtemp(path.join(os.tmpdir(), "components-")); t.after(() => rm(home, { recursive: true, force: true }));
  const overlaySyncs: string[] = [];
  const overlays = new ConfigOverlays(home, () => ({}), undefined, () => true, async dir => { overlaySyncs.push(path.relative(home, dir)); });
  let failSync = false;
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {},
    // Fails only the sync after the journal deletion (record and journal writes still sync fine).
    syncDir: async dir => { if (failSync && dir === path.join(home, "sudo") && !(await readFile(path.join(home, "sudo", "components.journal.json")).then(() => true, () => false))) throw Error("EIO"); } });
  failSync = true; // post-commit journal deletion cannot be synced
  await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  await assert.rejects(components.remove("agent-link"), /EIO/, "removal refused while the deletion is not durable");
  assert.equal((await components.status()).length, 1);
  failSync = false;
  assert.equal(await components.remove("agent-link"), true, "once synced, removal proceeds");
  // Rollback of a file that had no overlay values: its deletion is synced.
  overlaySyncs.length = 0;
  await overlays.restore(FILE, { grant: undefined, values: undefined });
  assert.ok(overlaySyncs.includes("config-overlays/values"), "values directory synced after the rollback deletion");
});

test("a published but unsynced record keeps its journal until the record is durable", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const sudoDir = path.join(home, "sudo"), journal = path.join(sudoDir, "components.journal.json");
  let failSync = false;
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {},
    syncDir: async dir => { if (failSync && dir === sudoDir) throw Error("EIO"); } });
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  const write = priv.write.bind(components);
  // Record renamed into place, then its directory sync fails (and keeps failing for now).
  priv.write = async c => { await write(c); failSync = true; throw Error("fsync failed"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" }), /not yet durable/);
  priv.write = write;
  await readFile(journal); // kept: a power loss could still restore the old record
  assert.deepEqual(await components.startupPlugins([]), [], "settlement fails closed while the record is not durable");
  await readFile(journal);
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  // Confirmation settles the journal before touching the record: still not durable, so it changes nothing.
  const recordBefore = await readFile(path.join(sudoDir, "components.json"), "utf8");
  await assert.rejects(components.confirmStartup(), /EIO/);
  assert.equal(await readFile(path.join(sudoDir, "components.json"), "utf8"), recordBefore, "record unchanged while the journal is unresolved");
  failSync = false;
  assert.equal((await components.startupPlugins([])).length, 3, "durable now: committed, journal discarded");
  await assert.rejects(readFile(journal), /ENOENT/);
});

test("an unverifiable record is never treated as absent by state changes", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  const record = path.join(home, "sudo", "components.json");
  const good = await readFile(record, "utf8");
  await writeFile(record, good.replace(/"mac": "[^"]+"/, '"mac": "x"'));
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", by: "op" }), /signature invalid/);
  assert.equal(await readFile(record, "utf8"), good.replace(/"mac": "[^"]+"/, '"mac": "x"'), "record not overwritten");
  assert.deepEqual(await components.startupPlugins([]), []);
  assert.ok((await overlays.forcedKeys())[FILE]?.length, "its forced releases are not withdrawn as orphans");
  const forcedBefore = await overlays.forcedKeys();
  await assert.rejects(components.remove("agent-link"), /signature invalid/);
  assert.deepEqual(await overlays.forcedKeys(), forcedBefore, "removal changes nothing under an unverifiable record");
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  await writeFile(record, good);
});

test("an unsupported directory fsync refuses the install instead of reporting durability", heavy(), async t => {
  const body = await archive(t);
  const home = await mkdtemp(path.join(os.tmpdir(), "components-")); t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "..", `${path.basename(home)}.tgz`); await writeFile(file, body); t.after(() => rm(file, { force: true }));
  const out = execFileSync(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "fixtures", "components-dirsync-einval.ts"), home, file], { encoding: "utf8" });
  assert.match(out, /RESULT refused .*EINVAL/);
  assert.match(out, /STATUS 0/);
});

test("an overlay update concurrent with a failing install is not lost by its rollback", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t, { policy: { [FILE]: ["relays", "shareStandalone"] } });
  await overlays.allow(FILE, ["relays", "shareStandalone"], "op");
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  // While the install runs (after its snapshot), the agent updates the same overlay; then the commit fails.
  let reached!: () => void; const atCommit = new Promise<void>(r => { reached = r; });
  priv.write = async () => { reached(); await new Promise(r => setTimeout(r, 30)); throw Error("disk full"); };
  const install = components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  await atCommit;
  const concurrent = overlays.set(FILE, { shareStandalone: false }); // outside the install's context
  await assert.rejects(install, /disk full/);
  await concurrent;
  const values = JSON.parse(await readFile(path.join(home, "config-overlays", "values", FILE), "utf8"));
  assert.equal(values.shareStandalone, false, "acknowledged concurrent update survives the rollback");
  assert.equal(values.relays, undefined, "the install's own change is rolled back");
});

test("while an install journal is unsettled, overlay updates settle it first or are refused", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t, { policy: { [FILE]: ["relays", "shareStandalone"] } });
  await overlays.allow(FILE, ["relays", "shareStandalone"], "op");
  const sudoDir = path.join(home, "sudo"), journal = path.join(sudoDir, "components.journal.json");
  let failSync = false;
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {},
    syncDir: async dir => { if (failSync && dir === sudoDir) throw Error("EIO"); } });
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  // The commit fails and the rollback's journal removal cannot be made durable: the journal stays open.
  priv.write = async () => { failSync = true; throw Error("disk full"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" }), /disk full/);
  await assert.rejects(overlays.set(FILE, { shareStandalone: false }), /EIO/, "refused while the journal cannot be settled");
  failSync = false;
  await overlays.set(FILE, { shareStandalone: false }); // settles first, then applies
  await assert.rejects(readFile(journal), /ENOENT/);
  // A later recovery has nothing left to replay over the acknowledged update.
  await components.startupPlugins([]);
  const values = JSON.parse(await readFile(path.join(home, "config-overlays", "values", FILE), "utf8"));
  assert.equal(values.shareStandalone, false);
});

test("recovery decides and replays under the overlay hold: a concurrent update is never overwritten", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t, { policy: { [FILE]: ["relays", "shareStandalone"] } });
  await overlays.allow(FILE, ["relays", "shareStandalone"], "op");
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  const priv = components as unknown as { write: (c: unknown) => Promise<void>; dropJournal: () => Promise<void> };
  // Leave an open journal behind (crash after the configuration step).
  const drop = priv.dropJournal.bind(components), write = priv.write.bind(components);
  priv.write = async () => { throw Error("crash"); };
  priv.dropJournal = async () => { throw Error("crash"); };
  await assert.rejects(components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" }), /crash/);
  priv.write = write; priv.dropJournal = drop;
  // Recovery (via remove) and an agent update race; whichever settles first, the update survives.
  const recovery = components.remove("agent-link").catch(() => false);
  const update = overlays.set(FILE, { shareStandalone: false });
  await Promise.all([recovery, update]);
  const values = JSON.parse(await readFile(path.join(home, "config-overlays", "values", FILE), "utf8"));
  assert.equal(values.shareStandalone, false, "acknowledged update survives");
  await assert.rejects(readFile(path.join(home, "sudo", "components.journal.json")), /ENOENT/);
});

test("removal commits the record before withdrawing its releases; either failure is recoverable", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} });
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  const write = priv.write.bind(components);
  // Record write fails: nothing changed (component recorded, its releases intact).
  const forced = await overlays.forcedKeys();
  priv.write = async () => { throw Error("disk full"); };
  await assert.rejects(components.remove("agent-link"), /disk full/);
  priv.write = write;
  assert.equal((await components.status()).length, 1);
  assert.deepEqual(await overlays.forcedKeys(), forced, "releases kept while the component stays recorded");
  // Crash right after the commit point (releases not yet withdrawn): the next start withdraws them.
  priv.write = async c => { await write(c); throw Error("crash"); };
  const unforce = overlays.unforce.bind(overlays);
  (overlays as unknown as { unforce: unknown }).unforce = async () => { throw Error("crash"); };
  await assert.rejects(components.remove("agent-link"), /could not be withdrawn yet/);
  priv.write = write; (overlays as unknown as { unforce: unknown }).unforce = unforce;
  assert.equal((await components.status()).length, 0, "committed: removed");
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  assert.deepEqual(await components.startupPlugins([]), []);
  assert.deepEqual(await overlays.forcedKeys(), {}, "orphaned releases withdrawn at start");
});

test("an uncertain removal is made durable before a retry withdraws; a failed start record fails closed", async t => {
  const body = await archive(t);
  const { home, overlays } = await setup(t);
  const sudoDir = path.join(home, "sudo");
  let failSync = false;
  const components = new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {},
    syncDir: async dir => { if (failSync && dir === sudoDir) throw Error("EIO"); } });
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  const forced = await overlays.forcedKeys();
  // Removal record renamed into place, its directory sync fails (and keeps failing).
  failSync = true;
  await assert.rejects(components.remove("agent-link"), /EIO/);
  await assert.rejects(components.remove("agent-link"), /EIO/, "retry refused while the removal is not durable");
  assert.deepEqual(await overlays.forcedKeys(), forced, "nothing withdrawn before the removal is durable");
  failSync = false;
  (overlays as unknown as { forcedSuspended: boolean }).forcedSuspended = false;
  assert.equal(await components.remove("agent-link"), true);
  assert.deepEqual(await overlays.forcedKeys(), {});
  // Start record cannot be written: no component loads and forced releases are suspended.
  await components.install("agent-link", { release: "overlay-v0.4.15", relay: "https://webui.example", by: "op" });
  const priv = components as unknown as { write: (c: unknown) => Promise<void> };
  const write = priv.write.bind(components);
  priv.write = async () => { throw Error("disk full"); };
  assert.deepEqual(await components.startupPlugins([]), []);
  priv.write = write;
  assert.equal((overlays as unknown as { forcedSuspended: boolean }).forcedSuspended, true);
});

test("real CLI: a component that breaks a later startup stage is never confirmed", heavy({ timeout: 60000 }), async t => {
  // The outbound plugin activates fine but registers a channel whose start fails (a later stage).
  const body = await archive(t, { "agent-link/outbound.mjs": `export default { apiVersion: 1, async activate(api) {
    api.registerChannel({ name: 'broken-link', async start() { throw Error('component channel start failed'); }, async send() {}, async stop() {} });
  } };\n` });
  const home = await mkdtemp(path.join(os.tmpdir(), "components-cli-")); t.after(() => rm(home, { recursive: true, force: true }));
  const overlays = new ConfigOverlays(home, () => ({}));
  await new Components(home, () => ({}), { fetch: fetcher(body), overlays, log: () => {} }).install("agent-link", { release: "overlay-v0.4.15", by: "op" });
  await writeFile(path.join(home, "hayate-agent.yaml"), JSON.stringify({ agent: "component-cli", softwareUpdates: { enabled: false }, memory: { enabled: false },
    dispatcher: { enabled: false }, mcp: { enabled: false }, home_address: { channel: "console", target: "local" } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(API_SERVER_|MATRIX_|SLACK_|HAYATE_AGENT_|HERMES_)/.test(key)));
  Object.assign(env, { HOME: home, HAYATE_AGENT_HOME: home });
  const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");
  const start = () => new Promise<string>(resolve => {
    const child = spawn(process.execPath, ["--max-old-space-size=384", "--import", "tsx", cli, "run", "--home", home, "--console"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let output = ""; child.stdout.on("data", b => { output += b; }); child.stderr.on("data", b => { output += b; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 40000);
    child.once("exit", () => { clearTimeout(timer); resolve(output); });
  });
  const status = async () => (await new Components(home, () => ({}), { overlays, log: () => {} }).status())[0]!;
  // One real start suffices: the attempt stays counted (auto-disable after repeated counted starts is unit-tested).
  const output = await start();
  assert.match(output, /component channel start failed/, output.slice(-1500));
  assert.doesNotMatch(output, /Started and ready/);
  const after = await status();
  assert.equal(after.state, "pending", "not confirmed: the failed start still counts");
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
