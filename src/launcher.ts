#!/usr/bin/env node
/** External owner: never wait for business idle and never overlap runtime writers. */
import { spawn } from "node:child_process";
import { realpathSync, lstatSync, readlinkSync, readFileSync, existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { SessionLock } from "./session-lock.js";
import { listenUpdateControl, closeUpdateControl } from "./update-control.js";
import type { Server } from "node:net";
import { NativeSoftwareUpdates, containerRuntime, softwareUpdatePolicy, webuiActivation, combineWebuiActivation, type WebuiActivation, type SoftwareUpdatePolicy } from "./software-updates.js";

export interface ForegroundOptions { updates?: { home: string; policy: SoftwareUpdatePolicy; external?: boolean }; delegateOwner?: boolean }
export async function foregroundOptions(args: string[]): Promise<ForegroundOptions> {
  if (args.length && args[0] !== "run") return {};
  const { loadConfig } = await import("./config.js");
  const index = args.indexOf("--home"), config = await loadConfig(index < 0 ? undefined : args[index + 1]);
  return { updates: { home: config.home, policy: softwareUpdatePolicy(config.softwareUpdates) }, delegateOwner: true };
}
/** A launcher that predates a policy key hands its own, older view of the configuration to the
 * installation it delegates to. The production entry (delegateOwner) therefore always re-reads its
 * own current configuration; explicit options remain authoritative for embedded callers and tests. */
/** WebUI activation the update owner must assume. The authority is the running child's own loaded settings,
 * which it reports with "hayate-runtime-ready"; until then (and for a child that does not report) the state is
 * "unknown", never a pre-start sample, so a settings change racing the child's startup cannot be missed. The child's
 * state is combined, fail-closed, with the current on-disk state: a later disable only takes effect at the next
 * start, and a later enable already applies to the next start. The observation is held from child start until the
 * exit has been fully processed (owner refresh AND activation decision), and only then released. */
export class RunningWebui {
  private started: WebuiActivation | undefined;
  constructor(private readonly observe: () => Promise<WebuiActivation>) {}
  begin(): void { this.started = "unknown"; }
  report(webui: unknown): void { if (this.started !== undefined && typeof webui === "boolean") this.started = webui ? "active" : "inactive"; }
  async current(): Promise<WebuiActivation> {
    const now = await this.observe();
    return this.started === undefined ? now : combineWebuiActivation(this.started, now);
  }
  release(): void { this.started = undefined; }
}

/** A replacement owner (policy, baseline or WebUI-state change) takes over exactly like the original: stopped when
 * shutting down, started (periodic checks, retained prepared notice) when the runtime is already ready, and left for
 * the pending "hayate-runtime-ready" otherwise. Without this, a live state change would silently end update checks. */
export function adoptReplacementOwner(owner: { start(): void; stop(): void }, state: { stopping: boolean; runtimeReady: boolean }, flush: () => void): void {
  if (state.stopping) owner.stop();
  else if (state.runtimeReady) { owner.start(); flush(); }
}

export async function startupPolicy(options: ForegroundOptions): Promise<SoftwareUpdatePolicy> {
  if (!options.updates) throw Error("No software update options");
  if (!options.delegateOwner) return options.updates.policy;
  const { loadConfig } = await import("./config.js");
  try { return softwareUpdatePolicy((await loadConfig(options.updates.home)).softwareUpdates); }
  catch { return options.updates.policy; } // Never fail startup on a transient read; missing authority only blocks new updates.
}
export function runtimeEntrypoint(executable: string): string {
  let selected = path.resolve(executable);
  for (let i = 0; lstatSync(selected).isSymbolicLink(); i++) {
    if (i >= 16) throw Error("Launcher symlink chain is too long");
    selected = path.resolve(path.dirname(selected), readlinkSync(selected));
  }
  return path.join(path.dirname(selected), "cli.js");
}
function baseline(entrypoint: string): string {
  const physical = realpathSync(entrypoint), hash = createHash("sha256").update(readFileSync(physical));
  const metadata = path.join(path.dirname(physical), "../build-info.json");
  if (existsSync(metadata)) hash.update(readFileSync(metadata));
  return physical + ":" + hash.digest("hex");
}
const ownEntrypoint = path.join(path.dirname(fileURLToPath(import.meta.url)), import.meta.url.endsWith(".ts") ? "cli.ts" : "cli.js");

/** One timer per child. A prepared update, session handoff or quiet runtime
 * never arms it. Allow a small IPC/reap margin beyond the shared JS budget. */
export function exitWatchdog(runtime: Pick<ReturnType<typeof spawn>, "pid" | "kill" | "exitCode" | "signalCode">) {
  let timeoutSeconds = 60;
  let timer: NodeJS.Timeout | undefined;
  let restarting = false, saved = false, forced = false, closed = false;
  const arm = () => {
    if (closed || timer) return; // repeated signals cannot extend the deadline
    timer = setTimeout(() => {
      if (closed || runtime.exitCode !== null || runtime.signalCode !== null) return;
      try { forced = runtime.kill("SIGKILL"); }
      catch { /* never release ownership on a failed kill */ }
      console.error(`[lifecycle] shutdown watchdog: ${forced ? "sent SIGKILL" : "could not signal"} to runtime ${runtime.pid}; ${saved ? "restart checkpoint saved" : "no confirmed restart checkpoint"}; waiting for close`);
    }, timeoutSeconds * 1000 + 2000);
  };
  return {
    arm,
    observe(value: { type?: string; timeoutSeconds?: unknown; restart?: unknown }) {
      if (closed || forced) return;
      const seconds = value.timeoutSeconds;
      if (value.type === "hayate-restart-saved" && restarting && value.restart === true) saved = true;
      if (timer || typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) return;
      if (value.type === "hayate-runtime-ready") timeoutSeconds = seconds;
      if (value.type !== "hayate-shutdown" || typeof value.restart !== "boolean") return;
      timeoutSeconds = seconds;
      restarting = value.restart;
      arm();
    },
    close(code: number | null, signal: NodeJS.Signals | null) {
      closed = true;
      clearTimeout(timer);
      // Neither a crash nor an external SIGKILL is a restart receipt.
      return forced && saved && signal === "SIGKILL" ? 75 : code;
    },
  };
}

export async function runForeground(entrypoint: string, args: string[], nodeArgs: string[] = process.execArgv, options: ForegroundOptions = {}): Promise<number> {
  let stopping = false, stopCode = 143;
  let child: ReturnType<typeof spawn> | undefined, updates: NativeSoftwareUpdates | undefined, lock: SessionLock | undefined;
  let resumeSession: string | undefined, preparedNotice: string | undefined, control: Server | undefined;
  const receipts = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  const send = (value: object) => { if (child?.connected) { try { child.send(value, () => {}); } catch {} } };
  const flush = () => {
    if (stopping || receipts.size || !preparedNotice || !child?.connected) return;
    send({ type: "hayate-software-event", event: "prepared", detail: preparedNotice }); preparedNotice = undefined;
  };
  const ack = (id: string) => { clearTimeout(receipts.get(id)); receipts.delete(id); flush(); };
  const clearReceipts = () => { for (const timer of receipts.values()) clearTimeout(timer); receipts.clear(); };
  // A running child keeps the WebUI it started with until it exits: a valid on-disk disable only takes effect
  // at lifecycle activation/restart.
  const runningWebui = new RunningWebui(() => webuiActivation(options.updates!.home));
  const makeOwner = async (policy: SoftwareUpdatePolicy) => {
    const webui = await runningWebui.current();
    const owner = new NativeSoftwareUpdates(options.updates!.home, policy, (event, detail) => {
      if (owner !== updates) return;
      if (event === "prepared") { preparedNotice = detail; flush(); }
      else send({ type: "hayate-software-event", event, detail });
    }, undefined, options.updates!.external, baseline(entrypoint), webui === "active", webui, () => runningWebui.current());
    return owner;
  };
  const delegate = async (selected: string) => {
    await closeUpdateControl(control, options.updates!.home); control = undefined;
    await updates?.close(); updates = undefined; await lock?.release(); lock = undefined;
    const next = await import(pathToFileURL(path.join(path.dirname(selected), "launcher.js")).href);
    if (typeof next.runForeground !== "function") throw Error("Selected lifecycle owner unavailable");
    return next.runForeground(entrypoint, args, nodeArgs, options) as Promise<number>;
  };
  if (options.updates && !(options.updates.external ?? containerRuntime())) {
    const directory = path.join(options.updates.home, "software-updates"); await mkdir(directory, { recursive: true, mode: 0o700 });
    lock = await SessionLock.acquire(path.join(directory, "owner.lock"));
  }
  try {
    if (options.updates) { updates = await makeOwner(await startupPolicy(options)); await updates.open(); }
    const selected = updates?.entrypoint(entrypoint) ?? entrypoint;
    if (options.delegateOwner && realpathSync(selected) !== realpathSync(ownEntrypoint)) return await delegate(selected);
  } catch (error) { await updates?.close(); await lock?.release(); throw error; }
  let runtimeReady = false;  // set by hayate-runtime-ready; a replacement owner must start whenever the runtime is already ready
  let refreshing = Promise.resolve();
  const refresh = () => {
    const next = refreshing.then(async () => {
      if (!options.updates || stopping) return;
      const { loadConfig } = await import("./config.js");
      const policy = softwareUpdatePolicy((await loadConfig(options.updates.home)).softwareUpdates);
      if (stopping) return;
      const webui = await runningWebui.current();
      if (JSON.stringify(policy) !== JSON.stringify(updates?.policy) || updates?.baseline !== baseline(entrypoint) || updates?.webuiState !== webui) {
        await updates?.close();
        if (stopping) return;
        preparedNotice = undefined; updates = await makeOwner(policy); await updates.open();
        adoptReplacementOwner(updates, { stopping, runtimeReady }, flush);
      }
    });
    refreshing = next.catch(() => {}); return next;
  };
  // Local CLI (`hayate-agent update`): same owner and request path as the in-agent /update command.
  // Only the lock holder serves it; a container/external owner has nothing to control here.
  if (lock && options.updates) {
    try {
      control = await listenUpdateControl(options.updates.home, action => refresh().then(() =>
        updates?.request(action) ?? { phase: "external-owner" as const, detail: "Native update owner unavailable", updatedAt: Date.now() }));
    } catch { control = undefined; } // Optional operator convenience; never block the agent start.
  }
  let watchdog: ReturnType<typeof exitWatchdog> | undefined;
  const signal = (name: NodeJS.Signals) => {
    stopping = true; updates?.stop(); stopCode = name === "SIGINT" ? 130 : name === "SIGHUP" ? 129 : 143;
    watchdog?.arm(); child?.kill(name);
  };
  const interrupt = () => signal("SIGINT"), terminate = () => signal("SIGTERM"), hangup = () => signal("SIGHUP");
  const removeSignals = () => { process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); process.off("SIGHUP", hangup); };
  process.on("SIGINT", interrupt); process.on("SIGTERM", terminate); process.on("SIGHUP", hangup);
  try {
    while (!stopping) {
      const env = { ...process.env }; delete env.HAYATE_RESTART_SESSION;
      if (resumeSession) env.HAYATE_RESTART_SESSION = resumeSession;
      if (options.updates) runningWebui.begin();
      runtimeReady = false;
      child = spawn(process.execPath, [...nodeArgs, updates?.entrypoint(entrypoint) ?? entrypoint, ...args], { stdio: ["inherit", "inherit", "inherit", "ipc"], env });
      const guard = exitWatchdog(child);
      watchdog = guard;
      child.on("message", message => {
        const value = message as { type?: string; id?: string; action?: string; session?: string; webui?: unknown };
        if (!value) return;
        guard.observe(value);
        if (value?.type === "hayate-restart" && /^[a-f0-9-]{36}$/.test(value.session ?? "")) resumeSession = value.session;
        if (value?.type === "hayate-webui-state") { runningWebui.report(value.webui); void refresh().catch(() => {}); }
        if (value?.type === "hayate-runtime-ready") { runtimeReady = true; runningWebui.report(value.webui); void refresh().then(() => { if (!stopping) { updates?.start(); flush(); } }).catch(() => {}); }
        if (value?.type === "hayate-software-ack" && receipts.has(value.id!)) ack(value.id!);
        if (value?.type !== "hayate-software-request" || !/^[a-f0-9-]{36}$/.test(value.id ?? "") || !["status", "check", "install", "update"].includes(value.action ?? "")) return;
        const id = value.id!; receipts.set(id, undefined);
        void refresh().then(() => updates?.request(value.action as "status" | "check" | "install") ?? { phase: "external-owner", detail: "Native update owner unavailable", updatedAt: Date.now() }).then(status => {
          send({ type: "hayate-software-status", id, status });
          const timer = setTimeout(() => ack(id), 1000); timer.unref(); receipts.set(id, timer);
        }).catch(() => { send({ type: "hayate-software-status", id, status: { phase: "failed", detail: "Inspect retained lifecycle status", updatedAt: Date.now() } }); ack(id); });
      });
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        // A failed signal can emit 'error' while the writer is still alive.
        // Only 'close' releases the ownership fence (also emitted on spawn failure).
        child!.on("error", () => console.error("[lifecycle] runtime process error; awaiting close"));
        child!.once("close", (code, signal) => resolve({ code: guard.close(code, signal), signal }));
      });
      watchdog = undefined; child = undefined; runtimeReady = false; clearReceipts();
      if (stopping) return result.code === 1 ? 1 : stopCode;
      if (result.code !== 75) return result.code ?? (result.signal === "SIGINT" ? 130 : 1);
      await refresh(); if (stopping) return stopCode;
      await updates?.afterExit(); runningWebui.release(); if (stopping) return stopCode;
      preparedNotice = undefined;
      const selected = updates?.entrypoint(entrypoint) ?? entrypoint;
      if (options.delegateOwner && realpathSync(selected) !== realpathSync(ownEntrypoint)) {
        removeSignals(); return await delegate(selected);
      }
    }
    return stopCode;
  } finally { clearReceipts(); await closeUpdateControl(control, options.updates?.home ?? ""); await updates?.close(); await lock?.release(); removeSignals(); }
}
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  foregroundOptions(process.argv.slice(2)).then(options => runForeground(runtimeEntrypoint(process.argv[1]), process.argv.slice(2), process.execArgv, options))
    .then(code => { process.exitCode = code; }).catch(() => { console.error("Hayate Agent could not start its runtime process."); process.exitCode = 1; });
}
