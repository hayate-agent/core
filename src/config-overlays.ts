import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, open, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { mkdirDurable, syncDirStrict, writeFileDurable } from "./durable.js";
import type { PluginModule } from "./plugins.js";

/**
 * Agent-writable overlays for read-only plugin configuration files (e.g. a ConfigMap mount).
 *
 * Three layers, each owned by a different authority:
 *  1. Installation (read-only, e.g. ConfigMap `hayate-agent.yaml`): `configOverlays` names which
 *     top-level keys of which file MAY ever be overlaid. Nothing else can be. Read at startup like
 *     the rest of the installation configuration; a narrower policy applies from the next start.
 *  2. Superadmin (`/config-overlay allow|revoke`, needs /sudo when configured): releases a subset of
 *     those keys. Grants and their signing key live in the sudo directory, guarded from agent tools
 *     like the sudo secret; the signature rejects edits in place, and a grant written elsewhere is
 *     never read.
 *
 * Threat model (same as /sudo, see `sudoSecretAccess`): within the agent's own uid the sudo-directory
 * guard is a deterrent, not a security boundary; a deliberately evasive shell could restore an old
 * grant file. The HARD boundary is layer 1: the installation file is read-only to the agent, so no
 * key outside `configOverlays` can ever be overlaid, whatever the agent does with local files.
 * Installations put only keys there whose agent-controlled values they accept in that worst case.
 *  3. Agent (`plugin_config_overlay`): writes values for released keys only. Plugins read the
 *     effective file through `api.config`; keys that are not released are never applied.
 */
export type ConfigOverlayPolicy = Record<string, string[]>;
const FILE = /^[a-z0-9][a-z0-9._-]{0,63}\.json$/;
const KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_BYTES = 64 * 1024;

export function validateConfigOverlayPolicy(value: unknown): asserts value is ConfigOverlayPolicy | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("configOverlays must map file names to key lists");
  for (const [file, keys] of Object.entries(value)) {
    if (!FILE.test(file)) throw Error(`configOverlays: invalid file name ${JSON.stringify(file)}`);
    if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== "string" || !KEY.test(key)) || new Set(keys).size !== keys.length) throw Error(`configOverlays.${file}: nonempty list of distinct top-level keys required`);
  }
}

/** `keys`: releases within the installation policy. `forced`: superadmin releases beyond it (components), revoked independently. */
interface Grants { version: 1; files: Record<string, { keys: string[]; by: string; at: string; forced?: string[] }> }
type Listener = () => void;

async function readSmall(file: string): Promise<string | undefined> {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw Error("Unsafe configuration overlay file");
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}
const plainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export class ConfigOverlays {
  readonly dir: string;
  private readonly grantsFile: string;
  /** In the sudo directory: protected from agent tools like the sudo secret itself. */
  readonly keyFile: string;
  private readonly listeners = new Map<string, Set<Listener>>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly home: string, private readonly policy: () => ConfigOverlayPolicy, private readonly now: () => Date = () => new Date(),
    /** Installation switch for superadmin-forced overlays (`components.enabled`); off: policy only. */
    private readonly forcing: () => boolean = () => true,
    /** Directory fsync (injectable for fault tests). */
    private readonly syncDirectory: (dir: string) => Promise<void> = syncDirStrict) {
    this.dir = path.join(home, "config-overlays");
    this.grantsFile = path.join(home, "sudo", "config-overlay-grants.json");
    this.keyFile = path.join(home, "sudo", "config-overlay.key");
  }
  // The hold token is valid only while its transaction runs: async work it spawned (e.g. a listener)
  // that outlives it must queue normally instead of inheriting reentrancy.
  private readonly inTransaction = new AsyncLocalStorage<{ active: boolean }>();
  private holding(): boolean { return this.inTransaction.getStore()?.active === true; }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    // Inside `transaction` the caller already holds the queue (reentrant): run directly.
    if (this.holding()) return work();
    const run = this.queue.catch(() => {}).then(work); this.queue = run; return run;
  }
  /**
   * Holds the overlay queue for a whole multi-step change (e.g. a component install with its
   * snapshot, changes and possible rollback): no other overlay mutation interleaves, so restoring a
   * snapshot can never overwrite an update acknowledged in between.
   */
  transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.holding()) return work();
    return this.serial(async () => {
      const hold = { active: true };
      try { return await this.inTransaction.run(hold, work); } finally { hold.active = false; }
    });
  }
  private settlement?: () => Promise<void>;
  /**
   * Pending multi-step work (e.g. an open component journal) that must be settled before any other
   * overlay mutation: otherwise a later rollback could overwrite an acknowledged update. Throws: refused.
   */
  setSettlement(settle: () => Promise<void>): void { this.settlement = settle; }
  /** A mutation outside a transaction: first settles pending work, under the same queue hold. */
  private mutate<T>(work: () => Promise<T>): Promise<T> {
    if (this.holding()) return work();
    return this.transaction(async () => { await this.settlement?.(); return work(); });
  }
  private async key(create: boolean): Promise<Buffer | undefined> {
    const text = await readSmall(this.keyFile);
    if (text !== undefined) {
      const stat = await lstat(this.keyFile);
      if (!stat.isFile() || stat.mode & 0o007 || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw Error("Unsafe configuration overlay key");
      // Kubernetes fsGroup re-adds group read/write to every file of the volume on each pod start.
      // Our own key with group bits only is tightened again; world access or another owner stays refused.
      if (stat.mode & 0o070) await chmod(this.keyFile, 0o600);
      const key = Buffer.from(text.trim(), "base64url");
      if (key.length !== 32) throw Error("Invalid configuration overlay key");
      return key;
    }
    if (!create) return undefined;
    await mkdirDurable(path.dirname(this.keyFile));
    const key = randomBytes(32);
    await writeFileDurable(this.keyFile, key.toString("base64url"), 0o600);
    return key;
  }
  private sign(key: Buffer, grants: Grants["files"]): string {
    // `forced` joins the signed tuple only when set, so existing grant files keep verifying.
    const canonical = JSON.stringify(Object.keys(grants).sort().map(file => [file, [...grants[file]!.keys].sort(), grants[file]!.by, grants[file]!.at,
      ...grants[file]!.forced ? [["forced", ...[...grants[file]!.forced!].sort()]] : []]));
    return createHmac("sha256", key).update(`hayate-config-overlay-grants\0${canonical}`).digest("base64url");
  }
  /** Verified grants intersected with the installation policy (plus forced keys). A tampered or unsigned file grants nothing. */
  async grants(): Promise<Grants["files"]> {
    const files = await this.signedGrants(), policy = this.policy(), result: Grants["files"] = {};
    for (const [file, entry] of Object.entries(files)) {
      // Forced keys are a superadmin decision beyond the installation policy (see `force`).
      const keys = [...new Set([...entry.keys.filter(key => policy[file]?.includes(key)), ...this.forcing() && !this.forcedSuspended ? entry.forced ?? [] : []])];
      if (keys.length) result[file] = { ...entry, keys };
    }
    return result;
  }
  /** The verified stored grants, unfiltered: the base for every change. */
  private async signedGrants(): Promise<Grants["files"]> {
    const text = await readSmall(this.grantsFile);
    if (text === undefined) return {};
    // An unusable key grants nothing (base configuration only); it never stops the agent or its plugins.
    const key = await this.key(false).catch(() => undefined);
    if (!key) return {};
    let parsed: { version?: unknown; files?: unknown; mac?: unknown };
    try { parsed = JSON.parse(text); } catch { return {}; }
    if (parsed.version !== 1 || !plainObject(parsed.files) || typeof parsed.mac !== "string") return {};
    const files = parsed.files as Grants["files"];
    for (const entry of Object.values(files)) if (!plainObject(entry) || !Array.isArray(entry.keys) || typeof entry.by !== "string" || typeof entry.at !== "string" ||
      entry.forced !== undefined && (!Array.isArray(entry.forced) || !entry.forced.length) ||
      [...entry.keys, ...entry.forced ?? []].some(key => typeof key !== "string" || !KEY.test(key))) return {};
    const expected = Buffer.from(this.sign(key, files)), actual = Buffer.from(parsed.mac);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return {};
    return files;
  }
  private async writeGrants(files: Grants["files"]): Promise<void> {
    const key = await this.key(true);
    await writeFileDurable(this.grantsFile, JSON.stringify({ version: 1, files, mac: this.sign(key!, files) }, null, 2) + "\n", 0o600, undefined, dir => this.syncDirectory(dir));
  }
  /** Superadmin only (caller enforces). Empty `keys` releases every key the installation allows. */
  allow(file: string, keys: string[], by: string): Promise<string[]> {
    return this.mutate(async () => {
      const allowed = this.policy()[file];
      if (!allowed) throw Error(`${file} is not overlayable in this installation (configOverlays)`);
      const chosen = keys.length ? keys : allowed;
      const refused = chosen.filter(key => !allowed.includes(key));
      if (refused.length) throw Error(`Not overlayable in this installation: ${refused.join(", ")} (allowed: ${allowed.join(", ")})`);
      const grants = await this.signedGrants();
      const merged = [...new Set([...(grants[file]?.keys ?? []).filter(key => allowed.includes(key)), ...chosen])];
      grants[file] = { ...grants[file], keys: merged, by, at: this.now().toISOString() };
      await this.writeGrants(grants);
      this.emit(file);
      return merged;
    });
  }
  /**
   * Superadmin only (caller enforces): release keys even where the installation policy does not
   * list them, e.g. for a component the operator installed. Installations that need the policy as a
   * hard boundary disable this with `components.enabled: false`.
   */
  force(file: string, keys: string[], by: string): Promise<string[]> {
    return this.mutate(async () => {
      if (!this.forcing()) throw Error("Forced configuration overlays are disabled in this installation (components.enabled: false)");
      if (!FILE.test(file) || !keys.length || keys.some(key => !KEY.test(key))) throw Error("Invalid forced overlay");
      const grants = await this.signedGrants();
      const forced = [...new Set([...(grants[file]?.forced ?? []), ...keys])];
      grants[file] = { keys: grants[file]?.keys ?? [], by, at: this.now().toISOString(), forced };
      await this.writeGrants(grants);
      this.emit(file);
      return forced;
    });
  }
  private forcedSuspended = false;
  /** Fail closed: forced releases stop applying in this process (e.g. ownership could not be reconciled). */
  suspendForced(): void { this.forcedSuspended = true; for (const file of this.listeners.keys()) this.emit(file); }
  /** Stored forced releases per file (whether or not forcing is currently enabled). */
  async forcedKeys(): Promise<Record<string, string[]>> {
    return Object.fromEntries(Object.entries(await this.signedGrants()).filter(([, entry]) => entry.forced?.length).map(([file, entry]) => [file, [...entry.forced!]]));
  }
  /** Withdraws forced keys only (e.g. on component removal); releases within the policy stay. */
  unforce(file: string, keys: string[]): Promise<void> {
    return this.mutate(async () => {
      const grants = await this.signedGrants(), entry = grants[file];
      if (!entry?.forced) return;
      const forced = entry.forced.filter(key => !keys.includes(key));
      if (forced.length) grants[file] = { ...entry, forced };
      else if (entry.keys.length) { const { forced: _drop, ...rest } = entry; grants[file] = rest; }
      else delete grants[file];
      await this.writeGrants(grants);
      this.emit(file);
    });
  }
  async baseExists(file: string): Promise<boolean> {
    if (!FILE.test(file)) throw Error("Invalid configuration file name");
    try { await lstat(path.join(this.home, file)); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  /** Superadmin only. Empty `keys` revokes the file; its overlay values stop applying immediately. */
  revoke(file: string, keys: string[]): Promise<string[]> {
    return this.mutate(async () => {
      const grants = await this.signedGrants(), entry = grants[file];
      const remaining = keys.length ? (entry?.keys ?? []).filter(key => !keys.includes(key)) : [];
      const forced = keys.length ? (entry?.forced ?? []).filter(key => !keys.includes(key)) : [];
      if (remaining.length || forced.length) grants[file] = { ...entry!, keys: remaining, ...forced.length ? { forced } : { forced: undefined } };
      else delete grants[file];
      if (grants[file] && !grants[file]!.forced) delete grants[file]!.forced;
      await this.writeGrants(grants);
      this.emit(file);
      return remaining;
    });
  }
  private overlayFile(file: string): string {
    if (!FILE.test(file)) throw Error("Invalid configuration file name");
    return path.join(this.dir, "values", file);
  }
  private async overlayValues(file: string): Promise<Record<string, unknown>> {
    const text = await readSmall(this.overlayFile(file));
    if (text === undefined) return {};
    const parsed = JSON.parse(text);
    if (!plainObject(parsed)) throw Error("Invalid configuration overlay");
    return parsed;
  }
  /** Exact stored state of a file (signed grant entry and overlay values), for rollback. */
  snapshot(file: string): Promise<{ grant?: Grants["files"][string]; values?: string }> {
    return this.serial(async () => ({ grant: (await this.signedGrants())[file], values: await readSmall(this.overlayFile(file)) }));
  }
  /** Restores a `snapshot` exactly (grant entry re-signed, overlay values rewritten or removed). */
  restore(file: string, state: { grant?: Grants["files"][string]; values?: string }): Promise<void> {
    return this.serial(async () => {
      const grants = await this.signedGrants();
      if (state.grant) grants[file] = state.grant; else delete grants[file];
      await this.writeGrants(grants);
      // Durable deletion too: a rollback is complete only when it survives power loss.
      if (state.values === undefined) {
        await rm(this.overlayFile(file), { force: true });
        // No values directory: there was nothing to delete.
        await this.syncDirectory(path.dirname(this.overlayFile(file))).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
      }
      else { await mkdirDurable(path.dirname(this.overlayFile(file))); await writeFileDurable(this.overlayFile(file), state.values, 0o600, undefined, dir => this.syncDirectory(dir)); }
      this.emit(file);
    });
  }
  /** Agent write: only released keys; `undefined` removes a key. Returns the stored overlay. */
  set(file: string, values: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.mutate(async () => {
      const granted = (await this.grants())[file]?.keys ?? [];
      const refused = Object.keys(values).filter(key => !granted.includes(key));
      if (refused.length) throw Error(`Not released for overlay: ${refused.join(", ")}${granted.length ? ` (released: ${granted.join(", ")})` : "; ask the operator for /config-overlay allow"}`);
      const current = await this.overlayValues(file).catch(() => ({} as Record<string, unknown>));
      for (const [key, value] of Object.entries(values)) if (value === undefined || value === null) delete current[key]; else current[key] = value;
      const text = JSON.stringify(current, null, 2) + "\n";
      if (Buffer.byteLength(text) > MAX_BYTES) throw Error("Configuration overlay too large");
      await mkdirDurable(path.dirname(this.overlayFile(file)));
      if (Object.keys(current).length) await writeFileDurable(this.overlayFile(file), text, 0o600, undefined, dir => this.syncDirectory(dir));
      else await rm(this.overlayFile(file), { force: true });
      this.emit(file);
      return current;
    });
  }
  /** Effective configuration: the installation file with released overlay keys replaced. */
  async read(file: string): Promise<Record<string, unknown>> {
    if (!FILE.test(file)) throw Error("Invalid configuration file name");
    const granted = (await this.grants())[file]?.keys ?? [];
    let base: unknown;
    try { base = JSON.parse(await readFile(path.join(this.home, file), "utf8")); }
    catch (error) {
      // No installation file: a released overlay alone (e.g. of an operator-installed component) is the configuration.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !granted.length) throw error;
      base = {};
    }
    if (!plainObject(base)) throw Error(`${file} must contain a JSON object`);
    if (!granted.length) return base;
    const overlay = await this.overlayValues(file);
    for (const key of granted) if (Object.hasOwn(overlay, key)) base[key] = overlay[key];
    return base;
  }
  async status(): Promise<{ file: string; overlayable: string[]; released: string[]; overlaid: string[] }[]> {
    const policy = { ...this.policy() }, grants = await this.grants();
    for (const [file, entry] of Object.entries(await this.signedGrants())) if (entry.forced && this.forcing()) policy[file] = [...new Set([...(policy[file] ?? []), ...entry.forced])];
    return Promise.all(Object.entries(policy).map(async ([file, overlayable]) => ({
      file, overlayable, released: grants[file]?.keys ?? [],
      overlaid: Object.keys(await this.overlayValues(file).catch(() => ({}))).filter(key => grants[file]?.keys.includes(key)) })));
  }
  onChange(file: string, listener: Listener): () => void {
    const set = this.listeners.get(file) ?? new Set(); set.add(listener); this.listeners.set(file, set);
    return () => { set.delete(listener); };
  }
  private emit(file: string): void {
    // Listeners run outside any transaction context: their own changes queue normally.
    this.inTransaction.exit(() => { for (const listener of this.listeners.get(file) ?? []) { try { listener(); } catch { /* a listener never blocks the change */ } } });
  }
}

/** Host capability for plugins: effective configuration and change notification. */
export interface HostConfig {
  read(file: string): Promise<Record<string, unknown>>;
  onChange(file: string, listener: () => void): () => void;
}
export function hostConfig(overlays: ConfigOverlays): HostConfig {
  return Object.freeze({ read: (file: string) => overlays.read(file), onChange: (file: string, listener: () => void) => overlays.onChange(file, listener) });
}

/** Agent tool: show and write released overlay keys. */
export function configOverlayPlugin(overlays: ConfigOverlays): PluginModule {
  return { apiVersion: 1, activate(api) {
    api.registerTool({ name: "plugin_config_overlay",
      description: "Change your own read-only installation configuration where the operator released it: action \"status\" lists overlayable files, released keys and current overlays; \"set\" writes top-level keys of a released file (value replaces the key; null removes your overlay for it). Only keys released with the operator command /config-overlay allow are accepted; ask the operator for that when a needed key is not released. The owning plugin applies the change itself.",
      parameters: { type: "object", additionalProperties: false, required: ["action"], properties: {
        action: { type: "string", enum: ["status", "set", "show"] },
        file: { type: "string", description: "Configuration file name, e.g. agent-link-outbound.json" },
        values: { type: "object", description: "Top-level keys to overlay (set)" },
      } },
      async execute(input) {
        if (input.action === "status") return JSON.stringify(await overlays.status());
        if (typeof input.file !== "string") throw Error("file required");
        if (input.action === "show") return JSON.stringify(await overlays.read(input.file));
        if (input.action !== "set" || !plainObject(input.values) || !Object.keys(input.values).length) throw Error("set needs nonempty values");
        const stored = await overlays.set(input.file, input.values);
        return JSON.stringify({ file: input.file, overlay: Object.keys(stored), effective: await overlays.read(input.file) });
      } });
  } };
}
