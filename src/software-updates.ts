import { startupQualificationProgram } from "./startup-qualification.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, stat, symlink, unlink, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { restoreVerifiedMatrixAddon } from "./native-addon-cache.js";
import { writeFileDurable } from "./durable.js";
import { variantPolicy, resolveVariant, verifyVariantReview, applyVariant, variantPluginLock,
  type VariantPolicy, type VariantIdentity, type ResolvedVariant } from "./software-variants.js";
import { retainedVariant, variantPayloadDigest } from "./software-variant-integrity.js";
import { compareRelease, publicReleaseSource, reviewedReleaseNotes } from "./release-notes.js";

export const softwareComponents = ["core", "plugins", "webui"] as const;
export type SoftwareComponent = typeof softwareComponents[number];
export interface SoftwareUpdateSource { repository: string; branch?: string }
export interface SoftwareUpdateConfig {
  enabled?: boolean;
  autoInstall?: boolean;
  checkEverySeconds?: number;
  sources?: Partial<Record<SoftwareComponent, SoftwareUpdateSource>>;
  variant?: VariantPolicy | null;
  /** Argv (no shell) that restarts the separately supervised, activated agent WebUI after a new selection. */
  webuiRestart?: string[];
  /** Retired: updates are not gated on, or even informed by, a CI status of the pair. Accepted and ignored so existing configs keep loading. */
  pairQualification?: unknown;
}
export interface SoftwareUpdatePolicy {
  enabled: boolean; autoInstall: boolean; checkEverySeconds: number;
  sources: Record<SoftwareComponent, Required<SoftwareUpdateSource>>;
  variant?: VariantPolicy | null;
  webuiRestart?: string[];
}
export function softwareUpdatePolicy(value: SoftwareUpdateConfig = {}): SoftwareUpdatePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !["enabled", "autoInstall", "checkEverySeconds", "sources", "variant", "webuiRestart", "pairQualification"].includes(k))) throw Error("Invalid softwareUpdates");
  if (value.webuiRestart !== undefined && (!Array.isArray(value.webuiRestart) || !value.webuiRestart.length || value.webuiRestart.length > 32 ||
      value.webuiRestart.some(a => typeof a !== "string" || !a.length || a.length > 1000 || a.includes("\0")))) throw Error("softwareUpdates.webuiRestart must be a non-empty argv string array");
  for (const key of ["enabled", "autoInstall"] as const) if (value[key] !== undefined && typeof value[key] !== "boolean") throw Error(`softwareUpdates.${key} must be boolean`);
  const checkEverySeconds = value.checkEverySeconds ?? 3600;
  if (!Number.isSafeInteger(checkEverySeconds) || checkEverySeconds < 60 || checkEverySeconds > 604800) throw Error("softwareUpdates.checkEverySeconds must be 60..604800");
  if (value.sources !== undefined && (!value.sources || typeof value.sources !== "object" || Array.isArray(value.sources) || Object.keys(value.sources).some(k => !softwareComponents.includes(k as SoftwareComponent)))) throw Error("Invalid software update sources");
  const sources = {} as SoftwareUpdatePolicy["sources"];
  for (const component of softwareComponents) {
    const source = value.sources?.[component] ?? { repository: `https://github.com/hayate-agent/${component}.git` };
    if (!source || typeof source.repository !== "string" || Object.keys(source).some(k => !["repository", "branch"].includes(k))) throw Error(`Invalid ${component} update source`);
    let valid = false;
    try { const url = new URL(source.repository); valid = ["https:", "ssh:", "file:"].includes(url.protocol) && !url.password && (url.protocol === "ssh:" || !url.username) && !url.search && !url.hash; } catch { /* Require an explicit URL, never shell fragments or Git command options. */ }
    const branch = source.branch ?? "main";
    if (!valid || source.repository.length > 2000 || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(branch) || branch.includes("..") || branch.includes("//")) throw Error(`Invalid ${component} repository/branch`);
    sources[component] = { repository: source.repository, branch };
  }
  return { enabled: value.enabled ?? true, autoInstall: value.autoInstall ?? true, checkEverySeconds, sources,
    ...(value.webuiRestart ? { webuiRestart: [...value.webuiRestart] } : {}),
    ...(value.variant !== undefined ? { variant: value.variant === null ? null : variantPolicy(value.variant) } : {}) };
}

/** Explicit activation only (fail closed): a configured webui gateway module that is not disabled. Baseline-only WebUI is not enough. */
export function webuiActivated(gatewayPlugins: Record<string, { module?: string; disabled?: boolean }> | undefined): boolean {
  const override = gatewayPlugins?.webui;
  return !override?.disabled && typeof override?.module === "string" && override.module.length > 0;
}

/** Uses the runtime's own SettingsService validation and layering (settings.local.yaml, then settings.d/*.yaml) with the
 * same installation defaults, instead of a parallel parser. "unknown" means the layers cannot be read or validated
 * (invalid/unreadable layer, invalid combination, symlinked settings.d, unreadable configuration). The runtime may
 * then still be running a previously active WebUI, so callers that GATE on qualification must treat unknown like
 * active; launcher startup itself must never fail on it. */
export type WebuiActivation = "active" | "inactive" | "unknown";
/** Fail-closed combination of two observations of the same installation (e.g. at child start and now). */
export function combineWebuiActivation(a: WebuiActivation, b: WebuiActivation): WebuiActivation {
  return a === "active" || b === "active" ? "active" : a === "unknown" || b === "unknown" ? "unknown" : "inactive";
}
/** The systemd user unit that supervises `pid`, from its cgroup (`/user.slice/user-<uid>.slice/user@<uid>.service/<slices>/<unit>.service`).
 * Only services of this user's own manager qualify: no scopes (terminal/ad-hoc processes), no system units, no other users. */
export async function userServiceUnit(pid: number, proc = "/proc", uid = process.getuid?.()): Promise<string | undefined> {
  if (uid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const text = await readFile(path.join(proc, String(pid), "cgroup"), "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const match = /^(?:0::|\d+:name=systemd:)(\/.*)$/.exec(line.trim());
    if (!match) continue;
    const parts = match[1]!.split("/").filter(Boolean);
    if (parts[0] !== "user.slice" || parts[1] !== `user-${uid}.slice` || parts[2] !== `user@${uid}.service`) return undefined;
    const unit = parts.slice(3).find(part => !part.endsWith(".slice"));
    return unit && /^[A-Za-z0-9:_.@-]{1,200}\.service$/.test(unit) ? unit : undefined;
  }
  return undefined;
}
export async function webuiActivation(home: string): Promise<WebuiActivation> {
  try {
    const { loadConfig } = await import("./config.js");
    const { SettingsService, runtimeSettingsDefaults } = await import("./settings.js");
    const config = await loadConfig(home);
    const service = new SettingsService(path.join(home, "settings.local.yaml"), runtimeSettingsDefaults(config));
    return webuiActivated((await service.strictLayers()).gatewayPlugins) ? "active" : "inactive";
  } catch { return "unknown"; }
}

/** Explicit, certain activation (variant patching, WebUI restart). Uncertain reads are not activation here. */
export async function webuiActivatedFromHome(home: string): Promise<boolean> {
  return await webuiActivation(home) === "active";
}

export function containerRuntime(): boolean {
  return process.env.HAYATE_RUNTIME_KIND === "container" || !!process.env.KUBERNETES_SERVICE_HOST || existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}
export type SoftwareUpdateAction = "status" | "check" | "install" | "update";
interface Plan { id: string; revisions: Record<SoftwareComponent, string>; sources: SoftwareUpdatePolicy["sources"]; variant?: VariantIdentity;
  variantSelector?: Pick<VariantPolicy, "repository" | "branch" | "manifest"> }
function variantSelector(policy: VariantPolicy): Plan["variantSelector"] {
  return { repository: policy.repository, branch: policy.branch, manifest: policy.manifest };
}
function planId(plan: Omit<Plan, "id">): string {
  return createHash("sha256").update(JSON.stringify({ revisions: plan.revisions, sources: plan.sources,
    ...(plan.variant ? { variant: { binding: plan.variant.binding, profile: plan.variant.profile,
      repository: plan.variant.repository, manifest: plan.variant.manifest, selector: plan.variantSelector } } : {}) })).digest("hex");
}
interface Selection { schema: 1; release: string; plan: Plan; baseline?: string; installation?: "automatic" | "operator" | "staged" }
export interface SoftwareUpdateStatus {
  phase: "idle" | "checking" | "available" | "preparing" | "prepared" | "activated" | "failed" | "external-owner" | "disabled";
  detail: string; requestId?: string; plan?: Plan; selection?: Selection; pendingSelection?: Selection;
  variantBaseCandidates?: Partial<Record<SoftwareComponent, string>>; updatedAt: number;
}
export type UpdateCommand = (command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>;

/** No shell, no prompts, finite command lifetime, no credential-bearing stderr in receipts. */
export const updateCommand: UpdateCommand = (command, args, cwd, additions, signal) => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|TZ|LANG|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH|LC_[A-Z_]+|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|SSH_AUTH_SOCK|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|https?_proxy|all_proxy|no_proxy|GIT_[A-Z_]+|NPM_CONFIG_[A-Z_]+|npm_config_[a-z_]+|NPM_TOKEN)$/.test(name)));
  const child = spawn(command, args, { cwd, env: { ...environment, GIT_TERMINAL_PROMPT: "0", ...additions },
    detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"] });
  let output = "", overflow = false;
  const terminate = () => {
    try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM"); } catch { /* Child may already have exited. */ }
    clearTimeout(timer); child.stdout.destroy(); child.unref();
    reject(Error("update preparation interrupted; active installation unchanged"));
  };
  const timer = setTimeout(terminate, 600_000);
  signal?.addEventListener("abort", terminate, { once: true });
  child.stdout.on("data", data => { const text = String(data); if (output.length + text.length > 1048576) overflow = true; else output += text; });
  const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", terminate); };
  child.once("error", () => { cleanup(); reject(Error("update command unavailable")); });
  child.once("close", code => { cleanup(); if (code === 0 && !overflow) resolve(output); else reject(Error("update command failed")); });
});

/** External foreground-owner service. Never awaits business idle or writes the
 * agent's ledgers, operator worktrees, config, credentials or running modules.
 * Preparation is private; selection is committed ONLY after the old child exits.
 */
export class NativeSoftwareUpdates {
  private status: SoftwareUpdateStatus = { phase: "idle", detail: "No source check yet", updatedAt: Date.now() };
  private selection?: Selection;
  private prepared?: Selection;
  private busy = false;
  private operatorInstall = false;
  private pending?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();
  private requests: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private readonly directory: string;
  private readonly abort = new AbortController();
  constructor(readonly home: string, readonly policy: SoftwareUpdatePolicy,
    private readonly notify: (event: "available" | "prepared", detail: string) => void,
    private readonly runCommand: UpdateCommand = updateCommand, private readonly external = containerRuntime(), readonly baseline?: string,
    readonly webuiEnabled = false, readonly webuiState?: WebuiActivation,
    private readonly observeWebui: (home: string) => Promise<WebuiActivation> = webuiActivation,
    private readonly proc = "/proc") {
    this.directory = path.join(home, "software-updates");
  }
  private command(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
    this.abort.signal.throwIfAborted();
    return this.runCommand(command, args, cwd, env, this.abort.signal);
  }
  async open(): Promise<void> {
    if (this.external) return; // A mounted native profile cannot replace container code.
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    let selectedBytes: string | undefined;
    try { selectedBytes = await readFile(path.join(this.directory, "selected.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw Error("Native selector unreadable; reconcile before starting"); }
    if (selectedBytes !== undefined) try {
      const selected = JSON.parse(selectedBytes) as Selection;
      await this.verifySelection(selected);
      // A service may start through `current` itself. Its entrypoint is then the
      // selected release, not an external replacement. Treating it as one lost the
      // selection and reinstalled the same revisions after every check.
      const own = await realpath(path.join(this.directory, "releases", selected.release, "core/dist/cli.js"));
      const running = selected.baseline === this.baseline || this.baseline?.replace(/:[a-f0-9]{64}$/, "") === own;
      if (selected.plan.variant && !running && this.policy.variant !== null)
        throw Error("External bootstrap replacement requires explicit variant migration");
      if (running) {
        await this.publishCurrent(selected);
        this.selection = selected;
        this.status = { phase: "activated", detail: "Selected native source installation", selection: selected, updatedAt: Date.now() };
      } // An externally replaced base supersedes its old self-update selector.
    } catch { throw Error("Invalid native update selection; reconcile before starting"); }
    try {
      const retained = JSON.parse(await readFile(path.join(this.directory, "status.json"), "utf8")) as SoftwareUpdateStatus;
      if (retained.phase === "prepared" && retained.pendingSelection && retained.pendingSelection.plan.id !== this.selection?.plan.id && retained.pendingSelection.baseline === this.baseline &&
          this.policy.enabled && !this.external && !!retained.pendingSelection.plan.variant === !!this.policy.variant &&
          JSON.stringify(retained.pendingSelection.plan.variantSelector) === JSON.stringify(this.policy.variant ? variantSelector(this.policy.variant) : undefined) &&
          JSON.stringify(retained.pendingSelection.plan.sources) === JSON.stringify(this.policy.sources)) {
        await this.verifySelection(retained.pendingSelection); this.prepared = retained.pendingSelection; this.status = retained;
      } else if (retained.phase === "prepared" && retained.pendingSelection?.plan.variant) {
        this.status = { ...this.status, phase: "failed", detail: "Prepared private variant policy changed; candidate not resumed, last-good selection retained", updatedAt: Date.now() };
      } else if (["checking", "preparing"].includes(retained.phase)) {
        this.status = { ...this.status, phase: "failed", detail: "Previous preparation interrupted; active selection unchanged; next check can prepare afresh", updatedAt: Date.now() };
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.status = { ...this.status, phase: "failed", detail: "Preparation journal unconfirmed; active selection unchanged", updatedAt: Date.now() }; }
    // After the journal is read: the pending (prepared) release must be known before anything is removed.
    await this.prune();
  }
  start(): void {
    if (this.timer || this.stopped || this.external || !this.policy.enabled) return;
    // A staged candidate (from a manual check) must not stop automatic updates:
    // with autoInstall the next scheduled check supersedes it.
    const superseded = () => this.prepared?.installation === "staged" && this.policy.autoInstall;
    if (this.prepared && !superseded()) {
      if (this.prepared.installation === "operator" || (this.prepared.installation !== "staged" && this.policy.autoInstall)) this.notify("prepared", "Previously validated source installation awaits durable restart");
      return;
    }
    const tick = async () => {
      this.timer = undefined;
      if (this.stopped) return;
      if (!this.busy && (!this.prepared || superseded())) void (async () => {
        if (this.prepared) { this.prepared = undefined; await this.save({ pendingSelection: undefined }); }
        await this.queue("check", this.policy.autoInstall);
      })().catch(() => {});
      this.timer = setTimeout(tick, this.policy.checkEverySeconds * 1000); this.timer.unref();
    };
    // Do not make startup depend on network availability. Preparation runs beside
    // the runtime and never consumes a Dispatcher/Main worker or its budget.
    this.timer = setTimeout(tick, this.policy.checkEverySeconds * 1000); this.timer.unref();
  }
  stop(): void { this.stopped = true; this.abort.abort(); clearTimeout(this.timer); this.timer = undefined; }
  async close(): Promise<void> {
    this.stop();
    await this.requests.catch(() => {});
    await this.pending?.catch(() => {});
    await this.writing.catch(() => {});
  }
  snapshot(): SoftwareUpdateStatus {
    if (this.external) return { phase: "external-owner", detail: "Container image updates belong to its deployment owner; /restart remains available", updatedAt: Date.now() };
    if (!this.policy.enabled) return { ...this.status, phase: "disabled", detail: "Native source updates disabled in agent configuration" };
    return structuredClone(this.status);
  }
  request(action: SoftwareUpdateAction): Promise<SoftwareUpdateStatus> {
    const next = this.requests.catch(() => {}).then(() => this.handleRequest(action));
    this.requests = next; return next;
  }
  private async handleRequest(action: SoftwareUpdateAction): Promise<SoftwareUpdateStatus> {
    if (!["status", "check", "install", "update"].includes(action)) throw Error("Invalid update action");
    if (action === "status" || this.external || !this.policy.enabled) return this.snapshot();
    if (this.busy && this.status.phase === "failed") await this.pending;
    if (this.busy) throw Error("Software preparation is already running; wait for it to finish");
    if (action === "install") {
      if (!this.prepared) throw Error("No prepared update; run /update check first");
      await this.verifySelection(this.prepared, true);
      this.prepared = { ...this.prepared, installation: "operator" };
      await writeFileDurable(path.join(this.directory, "releases", this.prepared.release, "prepared.json"), JSON.stringify(this.prepared) + "\n");
      await this.save({ pendingSelection: this.prepared, detail: "Prepared installation approved for durable restart" });
      this.notify("prepared", "Validated source installation explicitly approved for durable restart");
      return this.snapshot();
    }
    this.prepared = undefined;
    await this.save({ pendingSelection: undefined });
    return this.queue(action, action === "update");
  }
  private async queue(_action: "check" | "update", install: boolean): Promise<SoftwareUpdateStatus> {
    this.busy = true;
    this.operatorInstall = _action === "update";
    this.status = { ...this.status, phase: "checking", detail: "Checking configured Core, Plugins and WebUI sources", requestId: randomUUID(), updatedAt: Date.now() };
    // Durable acknowledgement before any network/build work. The command turn
    // never waits for installation and cannot become its own admission blocker.
    try { await this.save({}); } catch (error) { this.busy = false; throw error; }
    if (this.stopped) { this.busy = false; return this.snapshot(); }
    this.pending = this.run(install).finally(() => { this.busy = false; }).then(() => this.prune());
    void this.pending.catch(() => {});
    return this.snapshot();
  }
  private async save(patch: Partial<SoftwareUpdateStatus>): Promise<void> {
    if (this.stopped) return;
    const write = this.writing.catch(() => {}).then(async () => {
      if (this.stopped) return;
      const next = { ...this.status, ...patch, updatedAt: Date.now() };
      await writeFileDurable(path.join(this.directory, "status.json"), JSON.stringify(next) + "\n");
      if (!this.stopped) this.status = next;
    });
    this.writing = write; await write;
  }
  private async run(install: boolean): Promise<void> {
    let component: SoftwareComponent = "core", stage = "source lookup";
    try {
      await this.save({});
      const revisions = {} as Plan["revisions"];
      const variantBaseCandidates: Partial<Record<SoftwareComponent, string>> = {};
      let variant: ResolvedVariant | undefined;
      if (this.policy.variant) {
        stage = "private variant resolution";
        const checkout = path.join(this.directory, `variant-${randomUUID()}`); await mkdir(checkout, { mode: 0o700 });
        try { variant = await resolveVariant(this.policy.variant, checkout, (cmd, args, cwd, env) => this.command(cmd, args, cwd, env)); }
        finally { await rm(checkout, { recursive: true, force: true }); }
        if (variant.patches.some(p => p.component === "webui") && !this.webuiEnabled) {
          stage = "WebUI variant requires its explicit frontend deployment owner";
          throw Error("WebUI variant is not activated by the native Core owner");
        }
      }
      for (component of softwareComponents) {
        const source = this.policy.sources[component];
        if (variant) {
          if (source.repository !== variant.recipe.bases[component].repository) throw Error("Variant base repository differs from configured owner");
          revisions[component] = variant.recipe.bases[component].revision;
          const head = (await this.command("git", ["ls-remote", "--exit-code", source.repository, `refs/heads/${source.branch}`], this.directory)).trim().split(/\s+/)[0];
          if (!head || !/^[a-f0-9]{40}$/.test(head)) throw Error("Invalid variant base candidate");
          if (head !== revisions[component]) variantBaseCandidates[component] = head;
          continue; // New bases are proposals, never silently retarget approved code.
        }
        const result = await this.command("git", ["ls-remote", "--exit-code", source.repository, `refs/heads/${source.branch}`], this.directory);
        const lines = result.trim().split("\n");
        if (lines.length !== 1 || !/^[a-f0-9]{40}\s/.test(lines[0]!)) throw Error("invalid source identity");
        revisions[component] = lines[0]!.split(/\s/)[0]!;
      }
      const identity = { revisions, sources: this.policy.sources,
        ...(variant ? { variant: variant.identity, variantSelector: variantSelector(this.policy.variant!) } : {}) };
      const id = planId(identity);
      const plan: Plan = { id, ...identity };
      if (id === this.selection?.plan.id) {
        if (variant && Object.keys(variantBaseCandidates).length) {
          const changed = JSON.stringify(this.status.variantBaseCandidates) !== JSON.stringify(variantBaseCandidates);
          await this.save({ phase: "available", detail: "Private variant retained; new base commits require a revised recipe, tests and external review", plan, variantBaseCandidates });
          if (changed) this.notify("available", "Private variant base update requires a revised, externally reviewed recipe; current variant retained");
        } else await this.save({ phase: "activated", detail: "All configured sources and private variant are current", plan, variantBaseCandidates: undefined });
        return;
      }
      await this.save({ phase: "available", detail: "New source versions available; /update install downloads, validates and restarts", plan });
      this.notify("available", softwareComponents.map(c => `${c} ${revisions[c].slice(0, 12)}`).join(", "));
      if (this.stopped) return;
      const release = randomUUID(); const root = path.join(this.directory, "releases", release);
      await mkdir(root, { recursive: true, mode: 0o700 });
      await this.save({ phase: "preparing", detail: "Preparing isolated source installation; current work continues" });
      stage = "source download";
      for (component of softwareComponents) {
        const destination = path.join(root, component); await mkdir(destination);
        await this.command("git", ["init", "--quiet"], destination);
        await this.command("git", ["remote", "add", "origin", plan.sources[component].repository], destination);
        await this.command("git", ["fetch", "--depth=64", "origin", plan.revisions[component]], destination);
        await this.command("git", ["checkout", "--detach", "FETCH_HEAD"], destination);
        if ((await this.command("git", ["rev-parse", "HEAD"], destination)).trim() !== plan.revisions[component]) throw Error("source checkout mismatch");
      }
      if (variant && this.policy.variant) {
        stage = "independent exact-source review";
        const review = await verifyVariantReview(this.policy.variant, variant, this.abort.signal);
        stage = "private variant composition";
        await applyVariant(variant, Object.fromEntries(softwareComponents.map(c => [c, path.join(root, c)])) as Record<SoftwareComponent, string>,
          root, (cmd, args, cwd, env) => this.command(cmd, args, cwd, env));
        await variantPluginLock(path.join(root, "core"), path.join(root, "plugins"), variant);
        await writeFileDurable(path.join(root, "variant-recipe.json"), JSON.stringify(variant));
        await writeFileDurable(path.join(root, "variant-review.json"), JSON.stringify(review));
      }
      // Core's hash lock remains authoritative for bundled plugins, even if a
      // newer independent Plugins HEAD exists. Never silently rewrite that lock.
      component = "plugins"; stage = "locked plugin preparation";
      let bundledPlugins = variant?.patches.some(p => p.component === "plugins") ? path.join(root, "plugins") :
        existsSync(path.join(root, "core/vendor/plugins")) ? path.join(root, "core/vendor/plugins") : path.join(root, "plugins");
      const lockFile = path.join(root, "core", "plugins.lock.json");
      try {
        const lock = JSON.parse(await readFile(lockFile, "utf8"));
        if (!/^[a-f0-9]{40}$/.test(lock.revision)) throw Error("invalid plugin lock");
        if (variant && lock.revision !== revisions.plugins) throw Error("Variant Plugins base must exactly match Core lock");
        if (lock.revision !== revisions.plugins && bundledPlugins === path.join(root, "plugins")) {
          await this.command("git", ["fetch", "--depth=64", "origin", lock.revision], bundledPlugins);
          const locked = path.join(root, "bundled-plugins");
          await this.command("git", ["worktree", "add", "--detach", locked, lock.revision], bundledPlugins);
          bundledPlugins = locked;
        }
      } catch (error) { if (variant || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      component = "plugins"; stage = "release metadata";
      const metadata = path.join(root, "plugins", "shared");
      // Older plugin trees can be selected in a mixed-version install. Only new
      // producers carry this contract; do not make a legacy tree unbootable.
      if (existsSync(path.join(metadata, "runtime-release-info.mjs"))) {
        await writeFileDurable(path.join(metadata, "plugin-source-revision.txt"), revisions.plugins + "\n");
        await writeFileDurable(path.join(metadata, "plugin-runtime-build.json"), JSON.stringify({ schema: 1, revision: revisions.plugins, ...(variant ? { variant: variant.identity.binding } : {}) }) + "\n");
      }
      const comparison = async (c: SoftwareComponent, cwd: string, revision: string, previous?: string, paths?: string[]) => {
        // Do not export titles from private or custom upstreams. The user can
        // provide revision/variant-bound reviewed notes in those build contexts.
        if (variant || !publicReleaseSource(c, this.policy.sources[c].repository) || this.policy.sources[c].branch !== "main") return undefined;
        try {
          return await compareRelease(this.runCommand, cwd, c, revision, previous, AbortSignal.any([this.abort.signal, AbortSignal.timeout(6000)]), paths);
        } catch {
          this.abort.signal.throwIfAborted();
          // Managed publishers require notes. Native installs must still be able
          // to activate an otherwise qualified update with incomplete Git history.
          return undefined;
        }
      };
      const put = async (file: string, value: unknown) => { if (value) await writeFileDurable(file, JSON.stringify(value) + "\n"); };
      const previous = this.selection?.plan.revisions;
      const coreDir = path.join(root, "core"), webDir = path.join(root, "webui"), pluginsDir = path.join(root, "plugins");
      const variantBinding = variant?.identity.binding;
      const notes = async (c: SoftwareComponent, cwd: string, file: string) =>
        await reviewedReleaseNotes(path.join(cwd, file), c, revisions[c], variantBinding) ?? await comparison(c, cwd, revisions[c], previous?.[c]);
      const coreNotes = existsSync(path.join(coreDir, "src/runtime-versions.ts")) ? await notes("core", coreDir, "scripts/core-release-notes.json") : undefined;
      if (existsSync(path.join(metadata, "runtime-release-info.mjs"))) await put(path.join(metadata, "plugin-release-notes.json"), await notes("plugins", pluginsDir, "shared/plugin-release-notes.json"));
      if (existsSync(path.join(webDir, "dashboard/public/update-center.js"))) await put(path.join(webDir, "scripts/webui-release-notes.json"), await notes("webui", webDir, "scripts/webui-release-notes.json"));
      let bundledNotes: Awaited<ReturnType<typeof compareRelease>> | undefined;
      if (existsSync(path.join(coreDir, "src/runtime-versions.ts")) && existsSync(lockFile)) {
        const locked = JSON.parse(await readFile(lockFile, "utf8"));
        bundledNotes = await reviewedReleaseNotes(path.join(coreDir, "scripts/bundled-plugin-release-notes.json"), "plugins", locked.revision, locked.variant?.binding);
        if (!bundledNotes && bundledPlugins !== path.join(coreDir, "vendor/plugins") && locked.repository && publicReleaseSource("plugins", locked.repository) && locked.repository.replace(/\.git$/, "") === this.policy.sources.plugins.repository.replace(/\.git$/, "")) {
          const lastLock = this.selection ? await readFile(path.join(this.directory, "releases", this.selection.release, "core/plugins.lock.json"), "utf8").then(JSON.parse).catch(() => undefined) : undefined;
          bundledNotes = await comparison("plugins", bundledPlugins, locked.revision, lastLock?.revision, Object.keys(locked.files).map(name => "src/" + name));
        }
      }
      const buildEnv = { HAYATE_PLUGIN_SOURCE: bundledPlugins, ...(variant ? { HAYATE_WEBUI_VARIANT: variant.identity.binding } : {}),
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` };
      // The agent-link plugin ships its WebSocket runtime as a build artifact
      // (vendor/websocket.mjs is git-ignored). Without it the relay client and
      // dashboard live socket cannot load from the installed plugins tree, so
      // agents would need a hand-built overlay. Build it here, like Core/WebUI.
      component = "plugins"; stage = "plugin runtime preparation";
      const linkDirectory = path.join(root, "plugins", "agent-link");
      if (existsSync(path.join(linkDirectory, "package.json")) && existsSync(path.join(linkDirectory, "package-lock.json"))) {
        await this.command("npm", ["ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"], linkDirectory, buildEnv);
        await this.command("npm", ["run", "build"], linkDirectory, buildEnv);
        if (!existsSync(path.join(linkDirectory, "vendor/websocket.mjs"))) throw Error("agent-link WebSocket runtime was not built");
      }
      // The workspace plugin decodes uploaded images with sharp. Without it the plugin silently reports no image
      // support and every browser upload is refused ("This agent does not yet support image uploads"), so install the
      // pinned production dependencies and require the module to load before this tree can be selected.
      stage = "workspace plugin dependencies";
      const workspaceDirectory = path.join(root, "plugins", "workspace");
      if (existsSync(path.join(workspaceDirectory, "package.json")) && existsSync(path.join(workspaceDirectory, "package-lock.json"))) {
        await this.command("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], workspaceDirectory, buildEnv);
        await this.command(process.execPath, ["--input-type=module", "-e", "await import('sharp')"], workspaceDirectory, buildEnv);
      }
      // The PostgreSQL adapter loads pg from the dashboard plugin's own tree.
      // Older plugin revisions without that dependency remain valid update inputs.
      stage = "dashboard-api plugin dependencies";
      const dashboardDirectory = path.join(root, "plugins", "dashboard-api");
      const dashboardPackage = path.join(dashboardDirectory, "package.json");
      if (existsSync(dashboardPackage)) {
        const pkg = JSON.parse(await readFile(dashboardPackage, "utf8"));
        if (pkg.dependencies?.pg) {
          if (!existsSync(path.join(dashboardDirectory, "package-lock.json"))) throw Error("dashboard-api requires a lockfile for its production dependencies");
          await this.command("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], dashboardDirectory, buildEnv);
          await this.command(process.execPath, ["--input-type=module", "-e", "import { createRequire } from 'node:module'; createRequire(process.cwd() + '/workspace-storage/postgres.mjs')('pg')"], dashboardDirectory, buildEnv);
        }
      }
      for (component of ["core", "webui"] as const) {
        stage = "dependency installation";
        const cwd = path.join(root, component);
        await this.command("npm", ["ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"], cwd, buildEnv);
        const pkg = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8"));
        if (pkg.dependencies?.["@matrix-org/matrix-sdk-crypto-nodejs"]) {
          // npm12 may report successful rebuild while silently blocking this
          // install script. Run only this reviewed native downloader explicitly,
          // then require the addon so a missing binary fails before tests/stop.
          stage = "native dependency verification";
          const cacheSources = [fileURLToPath(new URL("../", import.meta.url)),
            ...(this.selection ? [path.join(this.directory, "releases", this.selection.release, "core")] : [])];
          if (!await restoreVerifiedMatrixAddon(cwd, cacheSources))
            await this.command(process.execPath, [path.join(cwd, "node_modules/@matrix-org/matrix-sdk-crypto-nodejs/download-lib.js")], cwd, buildEnv);
          await this.command(process.execPath, ["--input-type=commonjs", "-e", "require('@matrix-org/matrix-sdk-crypto-nodejs')"], cwd, buildEnv);
        }
        stage = "build"; await this.command("npm", ["run", "build"], cwd, buildEnv);
        // Development test suites belong to release CI, never to agent startup
        // or update admission. Only qualify the installed runtime entrypoints.
        if (variant) {
          stage = "private variant regressions";
          await this.command("npm", ["test"], cwd, buildEnv);
        }
        stage = "runtime entrypoint check";
        if (component === "core") {
          await this.command(process.execPath, ["--check", path.join(cwd, "dist/cli.js")], cwd, buildEnv);
          stage = "startup configuration compatibility";
          await this.command(process.execPath, ["--input-type=module", "--eval", startupQualificationProgram(cwd, this.home)], cwd, buildEnv);
        }
      }
      component = "core"; stage = "source identity metadata";
      await put(path.join(coreDir, "dist/core-release-notes.json"), coreNotes);
      await put(path.join(coreDir, "dist/bundled-plugin-release-notes.json"), bundledNotes);
      const corePackage = JSON.parse(await readFile(path.join(root, "core/package.json"), "utf8"));
      // Match only tags on the installed commit or its checked-out ancestors.
      // A newer uninstalled release must never become this runtime's version.
      const { sourceVersion } = await import("./source-version.js");
      let tags = "", history = "";
      try {
        const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(5000)]);
        history = await this.runCommand("git", ["rev-list", "--first-parent", "--max-count=64", revisions.core], path.join(root, "core"), undefined, signal);
        tags = await this.runCommand("git", ["ls-remote", "--tags", "origin", "refs/tags/v[0-9]*", "refs/tags/v[0-9]*^{}"], path.join(root, "core"), undefined, signal);
      } catch { /* Version lookup is informational, never an installation gate. */ }
      const version = sourceVersion(revisions.core, tags, history, corePackage.version);
      await writeFileDurable(path.join(root, "core/build-info.json"), JSON.stringify({ version, revision: revisions.core, ...(variant ? { variant: variant.identity } : {}) }) + "\n");
      const selection: Selection = { schema: 1, release, plan, installation: this.operatorInstall ? "operator" : (install ? "automatic" : "staged"), ...(this.baseline ? { baseline: this.baseline } : {}) };
      if (variant) await writeFileDurable(path.join(root, "variant-payload.json"), JSON.stringify({ binding: variant.identity.binding, sha256: await variantPayloadDigest(root) }));
      await writeFileDurable(path.join(root, "prepared.json"), JSON.stringify(selection) + "\n");
      await this.verifySelection(selection, true);
      if (this.stopped) { await this.save({ phase: "available", detail: "Prepared source retained; process owner is stopping" }); return; }
      this.prepared = selection;
      await this.save({ phase: "prepared", pendingSelection: selection, detail: (selection.installation === "staged" ? "Validated update downloaded; run /update install to activate" : "Validated installation prepared; requesting bounded durable restart") });
      if (selection.installation !== "staged") this.notify("prepared", `Core, Plugins, WebUI prepared (${id.slice(0, 12)})`);
    } catch (error) {
      await this.save({ phase: "failed", detail: `${component}: ${stage} failed; previous installation untouched; next scheduled check retries preparation` }).catch(() => {});
    }
  }
  private async verifySelection(selection: Selection, freshReview = false): Promise<void> {
    if (selection?.schema !== 1 || !/^[0-9a-f-]{36}$/.test(selection.release) || !/^[0-9a-f]{64}$/.test(selection.plan?.id ?? "")) throw Error("Invalid source selection");
    if (softwareComponents.some(c => !/^[a-f0-9]{40}$/.test(selection.plan.revisions?.[c] ?? "")) ||
        planId(selection.plan) !== selection.plan.id) throw Error("Source plan identity mismatch");
    softwareUpdatePolicy({ sources: selection.plan.sources });
    const root = path.join(this.directory, "releases", selection.release);
    const canonical = path.join(await realpath(this.directory), "releases", selection.release);
    if ((await realpath(root)) !== canonical || (await realpath(path.join(root, "core/dist/cli.js"))) !== path.join(canonical, "core/dist/cli.js")) throw Error("Source selection escapes installation");
    if (!(await stat(path.join(root, "core/dist/launcher.js"))).isFile()) throw Error("Missing native lifecycle owner");
    if (selection.plan.variant && this.policy.variant === undefined) throw Error("Variant cannot be silently dropped");
    if (selection.plan.variant) {
      const v = selection.plan.variant;
      if (this.policy.variant && (v.repository !== this.policy.variant.repository || v.manifest !== this.policy.variant.manifest)) throw Error("Variant owner changed");
      const resolved = JSON.parse(await readFile(path.join(root, "variant-recipe.json"), "utf8")) as ResolvedVariant;
      if (JSON.stringify(resolved.identity) !== JSON.stringify(v)) throw Error("Variant selection mismatch");
      const review = JSON.parse(await readFile(path.join(root, "variant-review.json"), "utf8"));
      retainedVariant(resolved, review);
      const payload = JSON.parse(await readFile(path.join(root, "variant-payload.json"), "utf8"));
      if (payload.binding !== v.binding || payload.sha256 !== await variantPayloadDigest(root)) throw Error("Prepared variant payload changed");
      if (freshReview && this.policy.variant) {
        if (JSON.stringify(selection.plan.variantSelector) !== JSON.stringify(variantSelector(this.policy.variant))) throw Error("Prepared variant selector changed");
        const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]);
        const checkout = path.join(this.directory, `verify-variant-${randomUUID()}`); await mkdir(checkout, { mode: 0o700 });
        try {
          const current = await resolveVariant(this.policy.variant, checkout,
            (cmd, args, cwd, env) => this.runCommand(cmd, args, cwd, env, signal));
          if (current.identity.binding !== resolved.identity.binding) throw Error("Prepared variant source changed");
          await verifyVariantReview(this.policy.variant, current, signal);
        } finally { await rm(checkout, { recursive: true, force: true }); }
      }
    }
    const prepared = JSON.parse(await readFile(path.join(root, "prepared.json"), "utf8"));
    if (JSON.stringify(prepared) !== JSON.stringify(selection) || !(await stat(path.join(root, "core/dist/cli.js"))).isFile()) throw Error("Unprepared source selection");
  }
  private async publishCurrent(selection: Selection): Promise<void> {
    const temporary = path.join(this.directory, `.current-${randomUUID()}`);
    try {
      await symlink(path.join("releases", selection.release), temporary, process.platform === "win32" ? "junction" : "dir");
      await rename(temporary, path.join(this.directory, "current"));
      // The following durable status publication fsyncs this same directory;
      // selected.json remains authoritative and boot repairs an interrupted link.
    } finally { await unlink(temporary).catch(() => {}); }
  }
  /** Called by the foreground process owner after close, never by a worker/tool.
   * No old runtime can write beside the selected replacement at this boundary. */
  async afterExit(): Promise<void> {
    if (!this.prepared || !this.policy.enabled || this.external || this.stopped ||
        (this.prepared.installation === "staged" || (this.prepared.installation !== "operator" && !this.policy.autoInstall))) return;
    try { await this.verifySelection(this.prepared, true); }
    catch (error) {
      if (!this.prepared.plan.variant && !this.selection?.plan.variant) throw error;
      // Old child exited at a durable checkpoint, not permission to drop its
      // variant. Resume last-good when approval was revoked or prepared bytes changed.
      if (this.selection) await this.verifySelection(this.selection);
      this.prepared = undefined;
      await this.save({ phase: "failed", pendingSelection: undefined, detail: "Activation verification failed; last-good installation retained" });
      return;
    }
    if (this.stopped) return;
    await writeFileDurable(path.join(this.directory, "selected.json"), JSON.stringify(this.prepared) + "\n", 0o600, () => {
      if (this.stopped) throw Error("Owner is stopping");
    });
    if (this.stopped) return;
    await this.publishCurrent(this.prepared);
    this.selection = this.prepared; this.prepared = undefined;
    await this.save({ phase: "activated", detail: "Old runtime exited; replacement installation selected", selection: this.selection, pendingSelection: undefined });
    await this.restartWebui();
    await this.prune();
  }
  /** Live processes started from a release publish `leases/<component>-<pid>.json` (the WebUI gateway and its detached PI
   * brokers keep loading code from it). Only leases of running processes count; a dead holder's lease is removed. */
  private async liveLeases(): Promise<Array<{ component: string; release: string; pid: number }>> {
    const directory = path.join(this.directory, "leases"), live: Array<{ component: string; release: string; pid: number }> = [];
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      if (!/^[a-z-]{1,32}-[0-9]{1,10}\.json$/.test(name)) continue;
      const lease = await readFile(path.join(directory, name), "utf8").then(text => JSON.parse(text) as { pid?: unknown; release?: unknown; component?: unknown }, () => undefined);
      if (!lease || typeof lease.release !== "string" || !/^[0-9a-f-]{36}$/.test(lease.release) || !Number.isSafeInteger(lease.pid) || (lease.pid as number) <= 1 ||
          !name.startsWith(`${String(lease.component)}-${lease.pid}.`)) continue;
      let alive = true;
      try { process.kill(lease.pid as number, 0); } catch (error) { alive = (error as NodeJS.ErrnoException).code === "EPERM"; }
      if (alive) live.push({ component: String(lease.component), release: lease.release, pid: lease.pid as number });
      else await unlink(path.join(directory, name)).catch(() => {});
    }
    return live;
  }
  /** Every activation leaves a complete source installation behind (~300 MB); nothing removed them, so a machine that
   * updates hourly ran out of disk (example: 196 releases, 59 GB, disk 100 %, the update itself then failed with ENOSPC).
   * Kept: the active release, the prepared one, and the two most recently written others as a way back. Everything else
   * - older activations and the half-downloaded leftovers of failed preparations - goes. Never throws, never runs while
   * a preparation is in progress (its directory has no prepared.json yet and is young). */
  private async prune(keepSpare = 2): Promise<void> {
    if (this.external || this.stopped || this.busy) return;
    try {
      const root = path.join(this.directory, "releases");
      // A release a live process still runs is never removed underneath it (Minato: the standalone WebUI gateway's
      // release was pruned, every new PI broker fork then failed with MODULE_NOT_FOUND and chats never started).
      const leased = (await this.liveLeases()).map(lease => lease.release);
      const protectedReleases = new Set([this.selection?.release, this.prepared?.release, this.status.pendingSelection?.release, ...leased].filter((x): x is string => !!x));
      // A service may boot through current itself. Its physical entrypoint then
      // differs from the selector's previous baseline, so selection can be unset.
      const canonicalRoot = await realpath(root);
      const current = await realpath(path.join(this.directory, "current")).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (current && path.dirname(current) === canonicalRoot) protectedReleases.add(path.basename(current));
      if (this.baseline) {
        const bootstrap = path.relative(canonicalRoot, this.baseline.replace(/:[a-f0-9]{64}$/, "")).split(path.sep);
        if (bootstrap.slice(1).join("/") === "core/dist/cli.js") protectedReleases.add(bootstrap[0]!);
      }
      const others: Array<{ name: string; time: number; prepared: boolean }> = [];
      for (const name of await readdir(root)) {
        if (!/^[0-9a-f-]{36}$/.test(name) || protectedReleases.has(name)) continue;
        const info = await stat(path.join(root, name)).catch(() => undefined);
        if (!info?.isDirectory()) continue;
        const prepared = await stat(path.join(root, name, "prepared.json")).then(file => file.isFile(), () => false);
        others.push({ name, time: info.mtimeMs, prepared });
      }
      const spare = new Set(others.filter(item => item.prepared).sort((a, b) => b.time - a.time).slice(0, keepSpare).map(item => item.name));
      for (const item of others) {
        if (spare.has(item.name) || this.busy || this.stopped) continue;
        // Without prepared.json it is a download in progress or its leftover: only leftovers older than a day are removed.
        if (!item.prepared && Date.now() - item.time < 86_400_000) continue;
        await rm(path.join(root, item.name), { recursive: true, force: true }).catch(() => {});
      }
    } catch { /* cleanup is best effort; an update never fails because of it */ }
  }
  /** The activated agent WebUI follows the new selection via its operator-configured
   * service manager. A separately supervised gateway that runs from an older managed
   * release (it holds a live `webui` lease) is equally restarted through the configured
   * command. Without a configured command the served gateway is found through that lease:
   * its own systemd user service (never this owner's unit, a scope, a system unit or another
   * user) is try-restarted once, so a WebUI-only update reaches the browser without any
   * host-specific restart wiring. Disabled/unconfigured WebUI without such a lease is never
   * touched; a failure keeps the committed Core selection and is reported in status. */
  private async restartWebui(): Promise<void> {
    if (this.stopped) return;
    const target = this.selection?.release;
    const stale = (await this.liveLeases()).filter(lease => lease.component === "webui" && lease.release !== target);
    if (this.stopped) return;
    let commands: string[][];
    if (this.policy.webuiRestart) {
      if (!this.webuiEnabled && !stale.length) return;
      commands = [this.policy.webuiRestart];
    } else {
      const own = await userServiceUnit(process.pid, this.proc);
      const units = new Set<string>();
      for (const lease of stale) {
        const unit = await userServiceUnit(lease.pid, this.proc);
        if (unit && unit !== own) units.add(unit);
      }
      commands = [...units].sort().map(unit => ["systemctl", "--user", "try-restart", unit]);
    }
    if (!commands.length || this.stopped) return;
    const session = Object.fromEntries(["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]
      .flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []));
    try {
      for (const argv of commands)
        await this.runCommand(argv[0]!, argv.slice(1), this.directory, session, AbortSignal.any([this.abort.signal, AbortSignal.timeout(60000)]));
      await this.save({ detail: "Old runtime exited; replacement installation selected; activated WebUI restarted" });
    } catch {
      await this.save({ detail: "Old runtime exited; replacement installation selected; activated WebUI restart failed" });
    }
  }
  entrypoint(original: string): string {
    return this.selection ? path.join(this.directory, "releases", this.selection.release, "core/dist/cli.js") : original;
  }
}
