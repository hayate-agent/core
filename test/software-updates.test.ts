import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { createHash } from "node:crypto";
import { heavy } from "./heavy.js";
import { runForeground } from "../src/launcher.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NativeSoftwareUpdates, softwareUpdatePolicy, updateCommand, type UpdateCommand } from "../src/software-updates.js";
import { defaultConfig } from "../src/config.js";

const revisions = { core: "a".repeat(40), plugins: "b".repeat(40), webui: "c".repeat(40) };
async function fixture(options: { vendored?: boolean; tags?: string; history?: string; metadataFailure?: boolean; webuiRestart?: string[]; webuiEnabled?: boolean; mismatchedPairLock?: boolean; noAgentLink?: boolean; linkBuildFails?: boolean; noLock?: boolean; noWorkspace?: boolean; sharpMissing?: boolean; noWorkspaceLock?: boolean; noDashboard?: boolean; noDashboardLock?: boolean; pgMissing?: boolean; proc?: string } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-update-"));
  const events: string[] = [], commands: Array<{ command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv }> = [];
  let fail = "";
  const heads = { ...revisions };
  const command: UpdateCommand = async (command, args, cwd, env) => {
    commands.push({ command, args, cwd, env });
    if (fail && args.includes(fail)) throw Error("PRIVATE_NETWORK_TOKEN never returned");
    const component = path.basename(cwd) as keyof typeof revisions;
    if (args[0] === "ls-remote" && args[1] === "--tags") {
      if (options.metadataFailure) throw Error("tag metadata unavailable");
      return options.tags ?? "";
    }
    if (args[0] === "rev-list") return options.history ?? "";
    if (args[0] === "ls-remote") {
      const source = String(args[2]).split("/").at(-1)!.replace(/\.git$/, "") as keyof typeof revisions;
      return heads[source] + "\trefs/heads/main\n";
    }
    if (args[0] === "checkout") {
      if (component === "core" || component === "webui") await writeFile(path.join(cwd, "package.json"), '{"scripts":{"build":"test"}}');
      if (component === "plugins" && !options.noAgentLink) {
        await mkdir(path.join(cwd, "agent-link"), { recursive: true });
        await writeFile(path.join(cwd, "agent-link/package.json"), '{"scripts":{"build":"x"}}');
        if (!options.noLock) await writeFile(path.join(cwd, "agent-link/package-lock.json"), "{}");
      }
      if (component === "plugins" && !options.noWorkspace) {
        await mkdir(path.join(cwd, "workspace"), { recursive: true });
        await writeFile(path.join(cwd, "workspace/package.json"), '{"dependencies":{"sharp":"0.35.5"}}');
        if (!options.noWorkspaceLock) await writeFile(path.join(cwd, "workspace/package-lock.json"), "{}");
      }
      if (component === "plugins" && !options.noDashboard) {
        await mkdir(path.join(cwd, "dashboard-api/workspace-storage"), { recursive: true });
        await writeFile(path.join(cwd, "dashboard-api/package.json"), '{"dependencies":{"pg":"8.23.1"}}');
        if (!options.noDashboardLock) await writeFile(path.join(cwd, "dashboard-api/package-lock.json"), "{}");
      }
      if (component === "core" && options.webuiEnabled)
        await writeFile(path.join(cwd, "plugins.lock.json"), JSON.stringify({ revision: options.mismatchedPairLock ? "d".repeat(40) : revisions.plugins, files: {} }));
      if (component === "core" && options.vendored) {
        await mkdir(path.join(cwd, "vendor/plugins"), { recursive: true });
        await mkdir(path.join(cwd, "vendor/plugin-assets", "f".repeat(40)), { recursive: true });
        await writeFile(path.join(cwd, "plugins.lock.json"), JSON.stringify({ revision: "e".repeat(40), files: {} }));
        await writeFile(path.join(cwd, "plugin-assets.lock.json"), JSON.stringify({ plugins: [{ revision: "f".repeat(40) }] }));
      }
      return "";
    }
    if (args[0] === "rev-parse") return heads[component] + "\n";
    if (options.sharpMissing && command === process.execPath && String(args.at(-1)).includes("import('sharp')")) throw Error("Cannot find package 'sharp'");
    if (options.pgMissing && command === process.execPath && String(args.at(-1)).includes("workspace-storage/postgres.mjs")) throw Error("Cannot find package 'pg'");
    if (command === "npm" && args[0] === "run" && component === "agent-link" && !options.linkBuildFails) {
      await mkdir(path.join(cwd, "vendor"), { recursive: true }); await writeFile(path.join(cwd, "vendor/websocket.mjs"), "export {}");
    }
    if (command === "npm" && args[0] === "run" && component === "core") {
      await mkdir(path.join(cwd, "dist")); await writeFile(path.join(cwd, "dist/cli.js"), "// validated fixture");
      await writeFile(path.join(cwd, "dist/launcher.js"), "export function runForeground() {};");
    }
    return "";
  };
  const pairPolicy = options.webuiEnabled ? {
    sources: Object.fromEntries(["core", "plugins", "webui"].map(repo => [repo, { repository: `https://forge.example/harness/${repo}.git` }])),
  } : {};
  const policy = softwareUpdatePolicy({ ...pairPolicy, ...(options.webuiRestart ? { webuiRestart: options.webuiRestart } : {}) });
  const owner = new NativeSoftwareUpdates(home, policy, (event, detail) => events.push(event + ":" + detail), command, false, undefined, options.webuiEnabled ?? false, undefined, undefined, options.proc);
  await owner.open();
  const settled = async (expected: string = "prepared") => {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
      const value = owner.snapshot();
      if (value.phase === expected || value.phase === "failed") return value;
      await new Promise(r => setTimeout(r, 5));
    }
    throw Error("preparation did not settle");
  };
  return { home, owner, events, commands, command, settled, fail: (value: string) => { fail = value; }, advanceCore: () => { heads.core = "d".repeat(40); }, advance: (component: keyof typeof revisions, revision: string) => { heads[component] = revision; }, cleanup: async () => { await owner.close(); await rm(home, { recursive: true, force: true }); } };
}

test("disabling WebUI next to an invalid unrelated setting is unknown, because the runtime keeps its last active settings", async () => {
  const { webuiActivation } = await import("../src/software-updates.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "webui-invalid-neighbour-"));
  try {
    const local = path.join(home, "settings.local.yaml");
    await writeFile(local, "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n");
    assert.equal(await webuiActivation(home), "active");
    await writeFile(local, "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n    disabled: true\nmcp:\n  enabled: not-a-boolean\n");
    assert.equal(await webuiActivation(home), "unknown", "valid disable + invalid unrelated key is not trusted");
    await writeFile(local, "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n    disabled: true\n");
    assert.equal(await webuiActivation(home), "inactive", "a fully valid disable is honoured");
    await writeFile(path.join(home, "hayate-agent.yaml"), "loop: [broken\n");
    assert.equal(await webuiActivation(home), "unknown", "unreadable installation configuration is unknown");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("updates never consult a CI status of the pair; a leftover pairQualification key is ignored (regression: Peter blocked for a day)", async () => {
  const f = await fixture({ webuiEnabled: true });
  const originalFetch = globalThis.fetch;
  try {
    // Any network access during preparation/activation fails the test: no forge status is asked for.
    globalThis.fetch = async () => { throw Error("update must not ask a CI authority"); };
    const policy = softwareUpdatePolicy({ sources: f.owner.policy.sources, pairQualification: { api: "https://forge.example/api/v1/repos/harness/webui", publisher: "x" } } as never);
    assert.equal((policy as unknown as Record<string, unknown>).pairQualification, undefined, "retired key is dropped");
    const { defaultConfig } = await import("../src/config.js");
    assert.equal((defaultConfig({ pairQualification: { api: "x", publisher: "y" } } as never).softwareUpdates as unknown as Record<string, unknown>).pairQualification, undefined);
    await f.owner.request("update");
    const prepared = await f.settled();
    assert.equal(prepared.phase, "prepared");
    assert.doesNotMatch(prepared.detail, /qualif|CI/i);
    await f.owner.afterExit();
    assert.ok(JSON.parse(await readFile(path.join(f.home, "software-updates/selected.json"), "utf8")).release, "activated");
    // Also for a Core whose lock differs from the Plugins head or that vendors its payload, and for an explicit staged install.
    for (const options of [{ mismatchedPairLock: true }, { vendored: true }]) {
      const g = await fixture({ webuiEnabled: true, ...options });
      try { await g.owner.request("update"); assert.equal((await g.settled()).phase, "prepared"); } finally { await g.cleanup(); }
    }
    const h = await fixture({ webuiEnabled: true });
    try { await h.owner.request("check"); assert.equal((await h.settled()).phase, "prepared"); await h.owner.request("install"); await h.owner.afterExit();
      assert.ok(JSON.parse(await readFile(path.join(h.home, "software-updates/selected.json"), "utf8")).release); } finally { await h.cleanup(); }
  } finally { globalThis.fetch = originalFetch; await f.cleanup(); }
});

test("an unreadable settings overlay never blocks an update", async () => {
  const f = await fixture({ webuiEnabled: false });
  try {
    await mkdir(path.join(f.home, "settings.d"));
    await writeFile(path.join(f.home, "settings.d/10-webui.yaml"), "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n");
    await writeFile(path.join(f.home, "settings.d/20-broken.yaml"), "gatewayPlugins: [unterminated\n  : :\n");
    const bare = new NativeSoftwareUpdates(f.home, softwareUpdatePolicy({ sources: f.owner.policy.sources }), () => {}, f.command, false, undefined, false);
    await bare.open();
    await bare.request("update");
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && !["failed", "prepared"].includes(bare.snapshot().phase);) await new Promise(r => setTimeout(r, 5));
    assert.equal(bare.snapshot().phase, "prepared");
    await bare.close();
  } finally { await f.cleanup(); }
});
test("update command preserves large tag listings and fails rather than silently truncating", async () => {
  const result = await updateCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(30000))"], process.cwd());
  assert.equal(result.length, 30000);
  await assert.rejects(updateCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(1100000))"], process.cwd()), /update command failed/);
});

test("startup defaults: hourly automatic checks, GitHub sources, one 60s restart budget", () => {
  const value = softwareUpdatePolicy();
  assert.equal(value.enabled, true); assert.equal(value.autoInstall, true); assert.equal(value.checkEverySeconds, 3600);
  for (const key of ["core", "plugins", "webui"] as const) assert.equal(value.sources[key].repository, `https://github.com/hayate-agent/${key}.git`);
  assert.equal(defaultConfig().lifecycle?.restartTimeoutSeconds, 60);
  assert.equal(defaultConfig({ lifecycle: { restartTimeoutSeconds: 12 } }).lifecycle?.restartTimeoutSeconds, 12);
  for (const invalid of [0, -1, NaN, Infinity, 1.5, 3601]) assert.throws(() => defaultConfig({ lifecycle: { restartTimeoutSeconds: invalid } }));
  for (const invalid of [-1, NaN, Infinity, 3601]) assert.throws(() => defaultConfig({ loop: { drainSeconds: invalid } as any }));
});

test("activated agent WebUI is restarted natively after selection; disabled or unconfigured WebUI is untouched", async () => {
  const restart = ["systemctl", "--user", "try-restart", "hayate-webui.service"];
  for (const [webuiEnabled, webuiRestart, expected] of [[true, restart, 1], [false, restart, 0], [true, undefined, 0]] as const) {
    const f = await fixture({ webuiEnabled, webuiRestart: webuiRestart ? [...webuiRestart] : undefined });
    try {
      await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
      assert.equal(f.commands.filter(c => c.command === "systemctl").length, 0, "no WebUI restart before old runtime exits");
      await f.owner.afterExit();
      const calls = f.commands.filter(c => c.command === "systemctl");
      assert.equal(calls.length, expected);
      if (expected) {
        assert.deepEqual(calls[0]!.args, restart.slice(1));
        const current = await readFile(path.join(f.home, "software-updates/selected.json"), "utf8");
        assert.ok(current, "selection is committed before the WebUI restart");
        assert.match(f.owner.snapshot().detail, /activated WebUI restarted/);
      }
      assert.equal(f.owner.snapshot().phase, "activated");
    } finally { await f.cleanup(); }
  }
  const f = await fixture({ webuiEnabled: true, webuiRestart: ["systemctl", "--user", "try-restart", "broken-webui.service"] });
  try {
    await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared"); f.fail("broken-webui.service");
    await f.owner.afterExit();
    assert.equal(f.owner.snapshot().phase, "activated", "WebUI restart failure must not roll back or fail the Core selection");
    assert.match(f.owner.snapshot().detail, /activated WebUI restart failed/);
    assert.match(f.owner.entrypoint("original"), /core\/dist\/cli.js$/);
  } finally { await f.cleanup(); }
  for (const invalid of [[], "systemctl", [""], [1]]) assert.throws(() => softwareUpdatePolicy({ webuiRestart: invalid as any }), /webuiRestart/);
});

test("all sources configurable without inheriting internal forge defaults; invalid refs/embedded secrets rejected", () => {
  const policy = softwareUpdatePolicy({ autoInstall: false, sources: { core: { repository: "https://git.vanillacore.net/harness/core.git", branch: "main" } } });
  assert.equal(policy.autoInstall, false); assert.equal(policy.sources.plugins.repository, "https://github.com/hayate-agent/plugins.git");
  for (const repository of ["https://token:secret@github.com/x/y", "--upload-pack=evil", "https://example.com/x?token=private", "garbage"]) assert.throws(() => softwareUpdatePolicy({ sources: { core: { repository } } }));
  for (const branch of ["-main", "a..b", "a b", "a//b"]) assert.throws(() => softwareUpdatePolicy({ sources: { core: { repository: "https://example.com/core.git", branch } } }));
});

test("install is durably scheduled outside command turn; three sources built, no selection before old runtime exits", async () => {
  const f = await fixture();
  try {
    const queued = await f.owner.request("update"); assert.equal(queued.phase, "checking"); assert.ok(queued.requestId);
    const persisted = JSON.parse(await readFile(path.join(f.home, "software-updates/status.json"), "utf8")); assert.equal(persisted.requestId, queued.requestId);
    assert.equal((await f.settled()).phase, "prepared");
    assert.equal(f.commands.filter(c => c.args[0] === "checkout").length, 3);
    assert.equal(f.commands.filter(c => c.command === "npm" && c.args[0] === "run" && !c.cwd.endsWith("/agent-link")).length, 2);
    const link = f.commands.filter(c => c.cwd.endsWith("/plugins/agent-link"));
    assert.deepEqual(link.map(c => c.args.slice(0, 2).join(" ")), ["ci --include=dev", "run build"], "agent-link WebSocket runtime is built by the updater");
    assert.ok(link.every(c => c.command === "npm"));
    await readFile(path.join(f.home, "software-updates/releases", (await readdir(path.join(f.home, "software-updates/releases")))[0]!, "plugins/agent-link/vendor/websocket.mjs"), "utf8");
    assert.ok(!f.commands.some(c => c.command === "npm" && c.args[0] === "test"), "development suites must not block installation or restart");
    assert.match(f.events.join("\n"), /available/); assert.match(f.events.join("\n"), /prepared/);
    await assert.rejects(readFile(path.join(f.home, "software-updates/selected.json")), /ENOENT/);
    assert.equal(f.owner.entrypoint("original"), "original");
    await f.owner.afterExit(); const entry = f.owner.entrypoint("original"); assert.match(entry, /core\/dist\/cli.js$/);
    assert.equal((await f.owner.request("status")).phase, "activated");
    const second = new NativeSoftwareUpdates(f.home, softwareUpdatePolicy(), () => {}, f.command, false);
    await second.open(); assert.equal(second.entrypoint("original"), entry);
    await second.request("check");
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && (second.snapshot().phase === "checking");) await new Promise(r => setTimeout(r, 5));
    assert.equal(second.snapshot().phase, "activated"); second.stop();
  } finally { await f.cleanup(); }
});

test("candidate startup configuration failure retains active runtime and never announces prepared restart", async () => {
  const f = await fixture();
  try {
    await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared"); await f.owner.afterExit();
    const before = await readFile(path.join(f.home, "software-updates/selected.json"), "utf8"), entry = f.owner.entrypoint("original");
    f.events.length = 0; f.advanceCore(); f.fail("--eval"); await f.owner.request("update"); const result = await f.settled("failed");
    assert.equal(result.phase, "failed"); assert.match(result.detail!, /startup configuration compatibility failed/);
    assert.equal(await readFile(path.join(f.home, "software-updates/selected.json"), "utf8"), before);
    assert.equal(f.owner.entrypoint("original"), entry); assert.ok(!f.events.some(event => event.startsWith("prepared:")));
    assert.doesNotMatch(result.detail!, /PRIVATE_NETWORK_TOKEN/);
  } finally { await f.cleanup(); }
});

test("installed build metadata records the checked-out version, not package.json's stale base", async () => {
  const f = await fixture({ tags: `${revisions.core}\trefs/tags/v0.1.253` });
  try {
    await f.owner.request("update"); const result = await f.settled(); assert.equal(result.phase, "prepared");
    const info = JSON.parse(await readFile(path.join(f.home, "software-updates/releases", result.pendingSelection!.release, "core/build-info.json"), "utf8"));
    assert.deepEqual(info, { version: "0.1.253", revision: revisions.core });
  } finally { await f.cleanup(); }
});

test("unavailable version metadata does not become an update/restart gate", async () => {
  const f = await fixture({ metadataFailure: true });
  try {
    await f.owner.request("update"); const result = await f.settled(); assert.equal(result.phase, "prepared");
    const info = JSON.parse(await readFile(path.join(f.home, "software-updates/releases", result.pendingSelection!.release, "core/build-info.json"), "utf8"));
    assert.equal(info.version, `0.0.0+git.${revisions.core.slice(0, 12)}`);
    await f.owner.afterExit(); assert.equal(f.owner.snapshot().phase, "activated");
  } finally { await f.cleanup(); }
});

test("public snapshots use hash-locked vendored sources rather than leaking private commit lookups", async () => {
  const f = await fixture({ vendored: true });
  try {
    await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
    assert.ok(!f.commands.some(c => c.args.includes("e".repeat(40)) || c.args.includes("f".repeat(40))));
    const build = f.commands.find(c => c.command === "npm" && c.args[0] === "run" && c.cwd.endsWith("/core"))!;
    assert.ok(build.env?.HAYATE_PLUGIN_SOURCE?.endsWith("/core/vendor/plugins"));
    assert.equal(build.env?.HAYATE_PLUGIN_ASSET_SOURCES, undefined, "removed frontend assets are not prepared even when stale metadata exists");
  } finally { await f.cleanup(); }
});

test("external service owner replacement supersedes a self-update selected from an older base", async () => {
  const f = await fixture();
  try {
    await f.owner.request("update"); await f.settled(); await f.owner.afterExit();
    const replaced = new NativeSoftwareUpdates(f.home, softwareUpdatePolicy(), () => {}, f.command, false, "/new/external/release/cli.js");
    await replaced.open(); assert.equal(replaced.entrypoint("new-external"), "new-external"); replaced.stop();
  } finally { await f.cleanup(); }
});

test("a service started through current keeps its selection and does not reinstall the running revisions (regression: Samuel restarted hourly)", async () => {
  const f = await fixture();
  try {
    await f.owner.request("update"); await f.settled(); await f.owner.afterExit();
    const cli = await realpath(path.join(f.home, "software-updates/current/core/dist/cli.js"));
    const restarted = new NativeSoftwareUpdates(f.home, f.owner.policy, () => {}, f.command, false, cli + ":" + "a".repeat(64));
    await restarted.open();
    assert.equal(restarted.snapshot().phase, "activated");
    const installs = () => f.commands.filter(row => row.command === "npm").length, before = installs();
    await restarted.request("update");
    for (let i = 0; i < 200 && ["checking", "available", "preparing"].includes(restarted.snapshot().phase); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(restarted.snapshot().phase, "activated"); assert.equal(restarted.snapshot().pendingSelection, undefined);
    assert.equal(installs(), before);
    await restarted.close();
  } finally { await f.cleanup(); }
});

test("check remains staged across owner restart even with automatic updates enabled", async () => {
  const f = await fixture();
  try {
    await f.owner.request("check");
    assert.equal((await f.settled()).pendingSelection?.installation, "staged");
    const events: string[] = [];
    const restored = new NativeSoftwareUpdates(f.home, softwareUpdatePolicy(), event => events.push(event), async () => { throw Error("staged restore must not fetch"); }, false);
    await restored.open(); restored.start();
    assert.equal(restored.snapshot().phase, "prepared");
    assert.equal(events.includes("prepared"), false);
    await restored.afterExit();
    assert.equal(restored.entrypoint("original"), "original");
    restored.stop();
  } finally { f.owner.stop(); await rm(f.home, { recursive: true, force: true }); }
});

test("a staged candidate does not stop scheduled automatic updates", async () => {
  const f = await fixture();
  try {
    await f.owner.request("check");
    const staged = await f.settled();
    assert.equal(staged.pendingSelection?.installation, "staged");
    f.advanceCore();
    let tick: (() => void) | undefined;
    const original = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms: number) => { if (ms === 3600_000) { tick = fn; return { unref() {} } as never; } return original(fn, ms); }) as typeof setTimeout;
    const events: string[] = [];
    const restored = new NativeSoftwareUpdates(f.home, softwareUpdatePolicy(), event => events.push(event), f.command, false);
    try { await restored.open(); restored.start(); } finally { globalThis.setTimeout = original; }
    assert.ok(tick, "a check is scheduled despite the staged candidate");
    tick!();
    for (let i = 0; i < 400 && restored.snapshot().pendingSelection?.installation !== "automatic"; i++) await new Promise(resolve => original(resolve, 10));
    const next = restored.snapshot();
    assert.equal(next.pendingSelection?.installation, "automatic");
    assert.equal(next.pendingSelection?.plan.revisions.core, "d".repeat(40));
    assert.ok(events.includes("prepared"));
    restored.stop();
  } finally { f.owner.stop(); await rm(f.home, { recursive: true, force: true }); }
});

test("a fresh check replaces staged revisions", async () => {
  const f = await fixture();
  try {
    await f.owner.request("check");
    const first = await f.settled();
    f.advanceCore();
    await f.owner.request("check");
    const next = await f.settled();
    assert.notEqual(next.pendingSelection?.plan.id, first.pendingSelection?.plan.id);
    assert.equal(next.pendingSelection?.plan.revisions.core, "d".repeat(40));
    assert.equal(next.pendingSelection?.installation, "staged");
  } finally { f.owner.stop(); await rm(f.home, { recursive: true, force: true }); }
});

test("operator check downloads without activation; install uses only the prepared sources", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.owner.request("install"), /No prepared update/);
    assert.equal(f.commands.length, 0);
    await f.owner.request("check"); assert.equal((await f.settled()).phase, "prepared");
    assert.ok(f.commands.some(c => c.command === "npm"));
    assert.equal(f.events.some(e => e.startsWith("prepared:")), false);
    assert.equal(f.owner.snapshot().pendingSelection?.installation, "staged");
    await f.owner.afterExit();
    assert.equal(f.owner.entrypoint("original"), "original");
    f.advanceCore();
    const before = f.commands.length;
    await f.owner.request("install");
    assert.equal(f.owner.snapshot().pendingSelection?.plan.revisions.core, revisions.core);
    assert.equal(f.commands.length, before, "install does not fetch or rebuild");
    assert.equal(f.events.some(e => e.startsWith("prepared:")), true);
    await f.owner.afterExit();
    assert.equal(f.owner.snapshot().phase, "activated");
  } finally { await f.cleanup(); }
});

test("build failure leaves selection unchanged, redacts secrets and can retry without a permanent busy fence", async () => {
  const f = await fixture();
  try {
    f.fail("build"); await f.owner.request("update"); assert.equal((await f.settled()).phase, "failed");
    assert.equal(f.owner.entrypoint("incumbent"), "incumbent"); assert.ok(!JSON.stringify(f.owner.snapshot()).includes("PRIVATE"));
    f.fail(""); await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
  } finally { await f.cleanup(); }
});

test("prepared transaction survives owner restart without blind build/install replay", async () => {
  const f = await fixture();
  try {
    await f.owner.request("update"); await f.settled(); f.owner.stop();
    const events: string[] = [];
    const restored = new NativeSoftwareUpdates(f.home, softwareUpdatePolicy(), e => events.push(e), async () => { throw Error("must not repeat build"); }, false);
    await restored.open(); restored.start(); assert.deepEqual(events, ["prepared"]);
    await restored.afterExit(); assert.notEqual(restored.entrypoint("incumbent"), "incumbent"); restored.stop();
  } finally { await f.cleanup(); }
});

for (const saved of [false, true]) test(`headless update: blocked exit with saved=${saved} only selects after confirmed checkpoint and death`, heavy({ timeout: 20000 }), async () => {
  const f = await fixture();
  try {
    const entry = path.join(f.home, "runtime.cjs");
    const pidFile = path.join(f.home, "incumbent");
    const source = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setTimeout(() => process.exit(6), 12000).unref();
      process.once('message', msg => {
        if (msg.event !== 'prepared') process.exit(9);
        process.send({type:'hayate-shutdown',restart:true,timeoutSeconds:1});
        if (${saved}) process.send({type:'hayate-restart-saved',restart:true});
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
        process.exit(8);
      });
      process.send({type:'hayate-runtime-ready',webui:false,timeoutSeconds:1});`;
    await writeFile(entry, source);
    const baseline = await realpath(entry) + ":" + createHash("sha256").update(source).digest("hex");
    const policy = softwareUpdatePolicy();
    const owner = new NativeSoftwareUpdates(f.home, policy, () => {}, f.command, false, baseline);
    try {
      await owner.open();
      await owner.request("update");
      for (let n = 0; n < 500 && !["prepared", "failed"].includes(owner.snapshot().phase); n++) await new Promise(r => setTimeout(r, 10));
    } finally { await owner.close(); }
    const candidate = owner.snapshot().pendingSelection;
    assert.ok(candidate);
    const updates = path.join(f.home, "software-updates");
    await writeFile(path.join(updates, "releases", candidate.release, "core/dist/cli.js"), `
      const pid=Number(require('fs').readFileSync(${JSON.stringify(pidFile)},'utf8'));
      try {process.kill(pid,0); process.exit(7)} catch (e) {if(e.code!=='ESRCH') throw e;}`);
    const code = await runForeground(entry, [], [], { updates: { home: f.home, policy, external: false } });
    assert.equal(code, saved ? 0 : 1);
    const status = JSON.parse(await readFile(path.join(updates, "status.json"), "utf8"));
    assert.equal(status.phase, saved ? "activated" : "prepared");
    if (saved) assert.equal(status.selection.release, candidate.release);
    else await assert.rejects(readFile(path.join(updates, "selected.json")), { code: "ENOENT" });
  } finally { await f.cleanup(); }
});

test("containers/disabled updates do not execute native git/npm or select cached installations", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-update-external-"));
  try {
    for (const external of [true, false]) {
      const owner = new NativeSoftwareUpdates(home, softwareUpdatePolicy({ enabled: external }), () => {}, async () => { throw Error("native command forbidden"); }, external);
      await owner.open(); owner.start();
      assert.equal((await owner.request("install")).phase, external ? "external-owner" : "disabled");
      await owner.afterExit(); assert.equal(owner.entrypoint("original"), "original"); owner.stop();
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("WebUI activation is explicit and fail-closed: enabled module activates, disabled or unconfigured does not", async () => {
  const { webuiActivated, webuiActivatedFromHome } = await import("../src/software-updates.js");
  assert.equal(webuiActivated({ webui: { module: "file:///x/webui.js" } }), true);
  assert.equal(webuiActivated({ webui: { module: "file:///x/webui.js", disabled: true } }), false);
  assert.equal(webuiActivated({ webui: { disabled: false } }), false, "baseline-only WebUI is not explicit activation");
  assert.equal(webuiActivated(undefined), false);
  const home = await mkdtemp(path.join(os.tmpdir(), "webui-activation-"));
  try {
    assert.equal(await webuiActivatedFromHome(home), false, "missing settings file stays fail-closed");
    await writeFile(path.join(home, "settings.local.yaml"), "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n");
    assert.equal(await webuiActivatedFromHome(home), true);
    await writeFile(path.join(home, "settings.local.yaml"), "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n    disabled: true\n");
    assert.equal(await webuiActivatedFromHome(home), false);
    // Startup must not fail on an overlay the runtime itself tolerates.
    await writeFile(path.join(home, "settings.local.yaml"), "gatewayPlugins: [unterminated\n  : : :\n");
    assert.equal(await webuiActivatedFromHome(home), false, "malformed overlay is not activation and does not throw");
    await rm(path.join(home, "settings.local.yaml"));
    await mkdir(path.join(home, "settings.local.yaml"));
    assert.equal(await webuiActivatedFromHome(home), false, "unreadable overlay is not activation and does not throw");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("WebUI activation sees the same layers as the runtime: settings.d enables, merges per field, and invalid layers do not", async () => {
  const { webuiActivatedFromHome, webuiActivation } = await import("../src/software-updates.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "webui-layers-"));
  try {
    const local = path.join(home, "settings.local.yaml"), dir = path.join(home, "settings.d");
    await mkdir(dir);
    assert.equal(await webuiActivatedFromHome(home), false, "empty layers");
    await writeFile(path.join(dir, "10-webui.yaml"), "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n");
    assert.equal(await webuiActivatedFromHome(home), true, "WebUI enabled only through a drop-in");
    await writeFile(path.join(dir, "20-off.yml"), "gatewayPlugins:\n  webui:\n    disabled: true\n");
    assert.equal(await webuiActivatedFromHome(home), false, "a later drop-in disables a field set earlier");
    await writeFile(path.join(dir, "30-on.yaml"), "gatewayPlugins:\n  webui:\n    disabled: false\n");
    assert.equal(await webuiActivatedFromHome(home), true, "name order decides, like the runtime");
    await writeFile(local, "gatewayPlugins:\n  webui:\n    module: file:///x/webui.js\n    disabled: true\n");
    await rm(path.join(dir, "20-off.yml")); await rm(path.join(dir, "30-on.yaml")); await rm(path.join(dir, "10-webui.yaml"));
    assert.equal(await webuiActivatedFromHome(home), false, "local layer alone, disabled");
    await writeFile(path.join(dir, "50-enable.yaml"), "gatewayPlugins:\n  webui:\n    disabled: false\n");
    assert.equal(await webuiActivatedFromHome(home), true, "drop-in re-enables a module configured in the local file");
    await writeFile(path.join(dir, "60-bad.yaml"), "gatewayPlugins: [unterminated\n  : :\n");
    assert.equal(await webuiActivatedFromHome(home), false, "an invalid layer invalidates the overlay, as in the runtime");
    await rm(dir, { recursive: true });
    await symlink(home, dir);
    assert.equal(await webuiActivatedFromHome(home), false, "symlinked settings.d is refused like the runtime");
    assert.equal(await webuiActivation(home), "unknown", "uncertain layers are unknown, never inactive");
    await rm(dir, { force: true }); await mkdir(dir);
    await writeFile(path.join(dir, "10.yaml"), "gatewayPlugins: [unterminated\n  : :\n");
    assert.equal(await webuiActivation(home), "unknown");
    await rm(dir, { recursive: true }); await rm(local, { force: true });
    assert.equal(await webuiActivation(home), "inactive", "certainly absent");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("a missing agent-link WebSocket runtime fails preparation instead of installing a broken plugin tree", async () => {
  const f = await fixture({ linkBuildFails: true });
  try {
    await f.owner.request("update");
    const value = await f.settled();
    assert.equal(value.phase, "failed");
    await assert.rejects(readFile(path.join(f.home, "software-updates/selected.json")), /ENOENT/);
  } finally { await f.cleanup(); }
});

test("the workspace plugin's pinned production dependencies (sharp, for image uploads) are installed and must load", async () => {
  const f = await fixture();
  try {
    await f.owner.request("update");
    assert.equal((await f.settled()).phase, "prepared");
    const workspace = f.commands.filter(c => c.cwd.endsWith("/plugins/workspace"));
    assert.deepEqual(workspace.map(c => c.command === "npm" ? c.args.join(" ") : "load sharp"), ["ci --omit=dev --ignore-scripts --no-audit --no-fund", "load sharp"]);
    assert.ok(!f.commands.some(c => c.cwd.endsWith("/plugins/workspace") && c.args[0] === "test"), "no development suite");
  } finally { await f.cleanup(); }
});

test("dashboard-api production dependencies are installed and pg resolves from the adapter", async () => {
  const f = await fixture();
  try {
    await f.owner.request("update");
    assert.equal((await f.settled()).phase, "prepared");
    const commands = f.commands.filter(c => c.cwd.endsWith("/plugins/dashboard-api"));
    assert.equal(commands.length, 2);
    assert.deepEqual(commands[0]!.args, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
    assert.equal(commands[1]!.command, process.execPath);
    assert.match(commands[1]!.args.at(-1)!, /workspace-storage\/postgres\.mjs.*\('pg'\)/);
  } finally { await f.cleanup(); }
});

test("missing pg or its lockfile fails preparation; an older plugin without dashboard-api remains supported", async () => {
  for (const options of [{ pgMissing: true }, { noDashboardLock: true }]) {
    const f = await fixture(options);
    try {
      await f.owner.request("update");
      assert.equal((await f.settled()).phase, "failed");
      await assert.rejects(readFile(path.join(f.home, "software-updates/selected.json")), /ENOENT/);
    } finally { await f.cleanup(); }
  }
  const older = await fixture({ noDashboard: true });
  try {
    await older.owner.request("update");
    assert.equal((await older.settled()).phase, "prepared");
    assert.ok(!older.commands.some(c => c.cwd.endsWith("/plugins/dashboard-api")));
  } finally { await older.cleanup(); }
});

test("a workspace plugin whose sharp does not load fails preparation instead of being installed without image support", async () => {
  const f = await fixture({ sharpMissing: true });
  try {
    await f.owner.request("update");
    assert.equal((await f.settled()).phase, "failed");
    await assert.rejects(readFile(path.join(f.home, "software-updates/selected.json")), /ENOENT/);
  } finally { await f.cleanup(); }
});

test("plugin trees without a workspace plugin or without its lockfile install nothing unpinned", async () => {
  const f = await fixture({ noWorkspace: true });
  try {
    await f.owner.request("update");
    assert.equal((await f.settled()).phase, "prepared");
    assert.ok(!f.commands.some(c => c.cwd.endsWith("/plugins/workspace")));
  } finally { await f.cleanup(); }
});

test("a workspace plugin without a lockfile is never installed unpinned", async () => {
  const f = await fixture({ noWorkspaceLock: true });
  try {
    await f.owner.request("update");
    assert.equal((await f.settled()).phase, "prepared");
    assert.ok(!f.commands.some(c => c.cwd.endsWith("/plugins/workspace")), "no unpinned npm install");
  } finally { await f.cleanup(); }
});

test("plugin trees without agent-link are prepared without an agent-link build", async () => {
  const f = await fixture({ noAgentLink: true });
  try {
    await f.owner.request("update");
    assert.equal((await f.settled()).phase, "prepared");
    assert.ok(!f.commands.some(c => c.cwd.endsWith("/plugins/agent-link")));
  } finally { await f.cleanup(); }
});

test("agent-link without a lockfile is never installed unpinned", async () => {
  const f = await fixture({ noLock: true });
  try {
    await f.owner.request("update");
    assert.equal((await f.settled()).phase, "prepared");
    assert.ok(!f.commands.some(c => c.cwd.endsWith("/plugins/agent-link")), "no unpinned npm install");
  } finally { await f.cleanup(); }
});

test("activation removes old releases and failed leftovers, keeps the active one, two spares and a young download", async () => {
  const f = await fixture();
  try {
    const releases = path.join(f.home, "software-updates/releases"); await mkdir(releases, { recursive: true });
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const hours = (h: number) => new Date(Date.now() - h * 3_600_000);
    const make = async (n: number, prepared: boolean, ageHours: number) => {
      const dir = path.join(releases, id(n)); await mkdir(path.join(dir, "core"), { recursive: true });
      await writeFile(path.join(dir, "core/blob"), "x".repeat(100)); if (prepared) await writeFile(path.join(dir, "prepared.json"), "{}");
      await utimes(dir, hours(ageHours), hours(ageHours));
    };
    for (let n = 1; n <= 6; n++) await make(n, true, 100 - n * 10);      // 6 older activations: 1 oldest ... 6 newest
    await make(20, false, 72); await make(21, false, 30);              // failed leftovers
    await make(22, false, 0.1);                                        // a download that is running right now
    await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
    await f.owner.afterExit(); assert.equal(f.owner.snapshot().phase, "activated");
    const left = (await readdir(releases)).sort();
    const active = f.owner.snapshot().selection!.release;
    assert.ok(left.includes(active), "the active release stays");
    assert.deepEqual(left.filter(name => name !== active), [id(5), id(6), id(22)], "two newest spares and the young download stay; the rest is gone");
  } finally { await f.cleanup(); }
});

test("a restart prunes only after the pending prepared release is known, even when newer spares exist", async () => {
  const f = await fixture();
  try {
    await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
    const pending = f.owner.snapshot().pendingSelection!.release;
    const releases = path.join(f.home, "software-updates/releases");
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    for (let n = 1; n <= 3; n++) {
      const dir = path.join(releases, id(n)); await mkdir(path.join(dir, "core"), { recursive: true }); await writeFile(path.join(dir, "prepared.json"), "{}");
      const future = new Date(Date.now() + n * 60_000); await utimes(dir, future, future); // newer than the pending release
    }
    const restored = new NativeSoftwareUpdates(f.home, softwareUpdatePolicy(), () => {}, f.command, false);
    await restored.open();
    try {
      const left = await readdir(releases);
      assert.ok(left.includes(pending), "the pending prepared release survives a restart");
      assert.deepEqual(left.filter(name => name !== pending).sort(), [id(2), id(3)], "two newest spares only");
    } finally { restored.stop(); }
  } finally { await f.cleanup(); }
});

test("pruning retains current and the physical launcher even without an in-memory selection", async () => {
  const f = await fixture();
  try {
    const dir = path.join(f.home, "software-updates"), root = path.join(dir, "releases");
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    for (let n = 1; n <= 5; n++) {
      const release = path.join(root, id(n));
      await mkdir(path.join(release, "core/dist"), { recursive: true });
      await writeFile(path.join(release, "core/dist/cli.js"), "");
      await writeFile(path.join(release, "prepared.json"), "{}");
      const old = new Date(Date.now() - (10 - n) * 3600000); await utimes(release, old, old);
    }
    await symlink(path.join("releases", id(1)), path.join(dir, "current"), "dir");
    const baseline = path.join(await realpath(root), id(2), "core/dist/cli.js") + ":" + "a".repeat(64);
    const owner = new NativeSoftwareUpdates(f.home, f.owner.policy, () => {}, f.command, false, baseline);
    try {
      await owner.open();
      assert.deepEqual((await readdir(root)).sort(), [id(1), id(2), id(4), id(5)]);
      assert.equal(await readFile(path.join(dir, "current/core/dist/cli.js"), "utf8"), "");
    } finally { await owner.close(); }
  } finally { await f.cleanup(); }
});

test("releases leased by a live process survive pruning; a dead holder's lease is dropped (regression: Minato MODULE_NOT_FOUND)", async () => {
  const f = await fixture();
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    const releases = path.join(f.home, "software-updates/releases"), leases = path.join(f.home, "software-updates/leases");
    await mkdir(releases, { recursive: true }); await mkdir(leases, { recursive: true });
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    for (let n = 1; n <= 6; n++) {
      const dir = path.join(releases, id(n)); await mkdir(path.join(dir, "webui"), { recursive: true }); await writeFile(path.join(dir, "prepared.json"), "{}");
      const old = new Date(Date.now() - (100 - n) * 3_600_000); await utimes(dir, old, old);
    }
    await writeFile(path.join(leases, `webui-${holder.pid}.json`), JSON.stringify({ schema: 1, component: "webui", pid: holder.pid, release: id(1) }));
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" }); await once(dead, "exit");
    await writeFile(path.join(leases, `pi-broker-${dead.pid}.json`), JSON.stringify({ schema: 1, component: "pi-broker", pid: dead.pid, release: id(2) }));
    await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
    await f.owner.afterExit();
    const active = f.owner.snapshot().selection!.release;
    const left = (await readdir(releases)).filter(name => name !== active).sort();
    assert.deepEqual(left, [id(1), id(5), id(6)], "the live gateway's release stays next to the two spares; the dead holder protects nothing");
    assert.deepEqual(await readdir(leases), [`webui-${holder.pid}.json`], "a dead holder's lease is removed");
  } finally { holder.kill(); await f.cleanup(); }
});

test("a standalone WebUI gateway on an older leased release is restarted by the configured command; without a lease nothing is touched", async () => {
  const restart = ["launchctl", "kickstart", "-k", "gui/501/net.hayate.pi-webui"];
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    for (const leased of [true, false]) {
      const f = await fixture({ webuiEnabled: false, webuiRestart: [...restart] });
      try {
        if (leased) {
          const leases = path.join(f.home, "software-updates/leases"); await mkdir(leases, { recursive: true });
          await writeFile(path.join(leases, `webui-${holder.pid}.json`), JSON.stringify({ schema: 1, component: "webui", pid: holder.pid, release: "00000000-0000-4000-8000-000000000001" }));
        }
        await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
        assert.equal(f.commands.filter(c => c.command === "launchctl").length, 0, "no restart before the old runtime exits");
        await f.owner.afterExit();
        const calls = f.commands.filter(c => c.command === "launchctl");
        assert.equal(calls.length, leased ? 1 : 0);
        if (leased) { assert.deepEqual(calls[0]!.args, restart.slice(1)); assert.match(f.owner.snapshot().detail, /activated WebUI restarted/); }
        assert.equal(f.owner.snapshot().phase, "activated");
      } finally { await f.cleanup(); }
    }
  } finally { holder.kill(); }
});

/** Drives the owner exactly like production: hourly scheduled check with the default autoInstall policy. */
async function scheduledOwner(f: Awaited<ReturnType<typeof fixture>>) {
  let tick: (() => void) | undefined;
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms: number) => { if (ms === 3600_000) { tick = fn; return { unref() {} } as never; } return original(fn, ms); }) as typeof setTimeout;
  try { f.owner.start(); } finally { globalThis.setTimeout = original; }
  assert.ok(tick, "scheduled check armed");
  return async () => {
    const before = f.owner.snapshot().requestId;
    globalThis.setTimeout = ((fn: () => void, ms: number) => ms === 3600_000 ? { unref() {} } as never : original(fn, ms)) as typeof setTimeout;
    try { tick!(); } finally { globalThis.setTimeout = original; }
    for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
      const value = f.owner.snapshot();
      if (value.requestId !== before && ["prepared", "activated", "failed"].includes(value.phase)) return value;
      await new Promise(r => original(r, 5));
    }
    throw Error("scheduled check did not settle");
  };
}
async function fakeProc(entries: Record<number, string | undefined>) {
  const proc = await mkdtemp(path.join(os.tmpdir(), "hy-proc-"));
  for (const [pid, cgroup] of Object.entries(entries)) {
    if (cgroup === undefined) continue;
    await mkdir(path.join(proc, pid), { recursive: true }); await writeFile(path.join(proc, pid, "cgroup"), cgroup);
  }
  return proc;
}
const userUnit = (unit: string, uid = process.getuid!()) => `0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}\n`;

test("the served WebUI unit is derived only from this user's own systemd services", async () => {
  const { userServiceUnit } = await import("../src/software-updates.js");
  const uid = process.getuid!();
  const proc = await fakeProc({
    10: userUnit("hayate-webui.service"), 11: `12:pids:/x\n1:name=systemd:/user.slice/user-${uid}.slice/user@${uid}.service/hayate-webui.service\n`,
    12: userUnit("run-u42.scope"), 13: userUnit("hayate-webui.service", uid + 1), 14: "0::/system.slice/hayate-webui.service\n",
    15: "0::/\n", 16: userUnit("evil;rm -rf.service"),
  });
  try {
    assert.equal(await userServiceUnit(10, proc), "hayate-webui.service");
    assert.equal(await userServiceUnit(11, proc), "hayate-webui.service", "cgroup v1 name=systemd hierarchy");
    for (const pid of [12, 13, 14, 15, 16, 17, 1, 0, -3]) assert.equal(await userServiceUnit(pid, proc), undefined, `pid ${pid} is not a restartable user service`);
  } finally { await rm(proc, { recursive: true, force: true }); }
});

test("scheduled automatic updates activate Core-only, WebUI-only and Plugin-only changes and restart the served WebUI from its lease; an unchanged check is a no-op", async () => {
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const proc = await fakeProc({ [holder.pid!]: userUnit("hayate-webui.service"), [process.pid]: userUnit("hayate-agent.service") });
  const f = await fixture({ webuiEnabled: true, proc });
  try {
    assert.equal(f.owner.policy.autoInstall, true); assert.equal(f.owner.policy.webuiRestart, undefined, "no host-specific restart wiring");
    const leases = path.join(f.home, "software-updates/leases"); await mkdir(leases, { recursive: true });
    const lease = (release: string) => writeFile(path.join(leases, `webui-${holder.pid}.json`), JSON.stringify({ component: "webui", pid: holder.pid, release }));
    await lease("00000000-0000-4000-8000-000000000001");
    const check = await scheduledOwner(f);
    const restarts = () => f.commands.filter(c => c.command === "systemctl");
    let expected = { ...revisions };
    for (const [component, revision] of [[undefined, ""], ["core", "1".repeat(40)], ["webui", "2".repeat(40)], ["plugins", "3".repeat(40)]] as const) {
      if (component) { f.advance(component, revision); expected = { ...expected, [component]: revision }; }
      const before = restarts().length;
      const prepared = await check();
      assert.equal(prepared.phase, "prepared", `${component ?? "initial"} update is prepared`);
      assert.equal(prepared.pendingSelection?.installation, "automatic", "activated without /update install");
      assert.deepEqual(prepared.pendingSelection?.plan.revisions, expected);
      assert.equal(restarts().length, before, "nothing is restarted before the old runtime exits");
      await f.owner.afterExit();
      const selected = JSON.parse(await readFile(path.join(f.home, "software-updates/selected.json"), "utf8"));
      assert.deepEqual(selected.plan.revisions, expected);
      assert.equal(await realpath(path.join(f.home, "software-updates/current")), await realpath(path.join(f.home, "software-updates/releases", selected.release)));
      assert.deepEqual(restarts().slice(before).map(c => c.args), [["--user", "try-restart", "hayate-webui.service"]], "served WebUI restarted exactly once, after selection");
      assert.match(f.owner.snapshot().detail, /activated WebUI restarted/);
      await lease(selected.release); // the restarted gateway now serves the selected release
    }
    const before = restarts().length, selectedBefore = await readFile(path.join(f.home, "software-updates/selected.json"), "utf8");
    const unchanged = await check();
    assert.equal(unchanged.phase, "activated"); assert.equal(unchanged.pendingSelection, undefined);
    await f.owner.afterExit();
    assert.equal(await readFile(path.join(f.home, "software-updates/selected.json"), "utf8"), selectedBefore, "no reactivation");
    assert.equal(restarts().length, before, "a gateway already serving the selection is not restarted");
  } finally { holder.kill(); await f.cleanup(); await rm(proc, { recursive: true, force: true }); }
});

test("a derived WebUI restart never targets the owner's own unit, scopes, other users or system units; explicit webuiRestart keeps precedence", async () => {
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const uid = process.getuid!();
  try {
    for (const cgroup of [userUnit("hayate-agent.service"), userUnit("run-u7.scope"), userUnit("hayate-webui.service", uid + 1), "0::/system.slice/hayate-webui.service\n", undefined]) {
      const proc = await fakeProc({ [holder.pid!]: cgroup, [process.pid]: userUnit("hayate-agent.service") });
      const f = await fixture({ webuiEnabled: true, proc });
      try {
        const leases = path.join(f.home, "software-updates/leases"); await mkdir(leases, { recursive: true });
        await writeFile(path.join(leases, `webui-${holder.pid}.json`), JSON.stringify({ component: "webui", pid: holder.pid, release: "00000000-0000-4000-8000-000000000001" }));
        await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
        await f.owner.afterExit();
        assert.equal(f.owner.snapshot().phase, "activated");
        assert.equal(f.commands.filter(c => c.command === "systemctl").length, 0, `no restart for ${cgroup ?? "an unreadable cgroup"}`);
      } finally { await f.cleanup(); await rm(proc, { recursive: true, force: true }); }
    }
    const proc = await fakeProc({ [holder.pid!]: userUnit("hayate-webui.service"), [process.pid]: userUnit("hayate-agent.service") });
    const f = await fixture({ webuiEnabled: false, webuiRestart: ["launchctl", "kickstart", "-k", "gui/501/net.hayate.pi-webui"], proc });
    try {
      const leases = path.join(f.home, "software-updates/leases"); await mkdir(leases, { recursive: true });
      await writeFile(path.join(leases, `webui-${holder.pid}.json`), JSON.stringify({ component: "webui", pid: holder.pid, release: "00000000-0000-4000-8000-000000000001" }));
      await f.owner.request("update"); assert.equal((await f.settled()).phase, "prepared");
      await f.owner.afterExit();
      assert.equal(f.commands.filter(c => c.command === "launchctl").length, 1);
      assert.equal(f.commands.filter(c => c.command === "systemctl").length, 0, "the configured command is the only restart");
    } finally { await f.cleanup(); await rm(proc, { recursive: true, force: true }); }
  } finally { holder.kill(); }
});
