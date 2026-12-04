import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { mkdirDurable, syncDirStrict, writeFileDurable } from "./durable.js";
import type { ConfigOverlays } from "./config-overlays.js";

/**
 * Operator-installed plugin components (e.g. the outbound AgentLink that attaches an agent to a
 * central WebUI) for installations whose plugin list is read-only (Kubernetes ConfigMap).
 *
 * Authority: `/component install` is a superadmin command (an active `/sudo` when configured) that
 * only authentic operator channel input can run. It downloads a release archive from an origin the
 * installation trusts (`components.sources`), optionally pinned by sha256, unpacks it into
 * `<home>/components/<release>-<digest>` and records the enabled entry points in a signed record in
 * the sudo directory. The next start loads them after the installation's own plugins. The
 * installation can switch the mechanism off entirely (`components.enabled: false`).
 *
 * Integrity: every installed file's sha256 is in the signed record; a modified, missing or
 * unsigned component is never loaded. A component whose activation kept failing is disabled after
 * two attempts so it can never crash-loop the agent; `/component remove` restores the base setup.
 * Like `/sudo` and configuration overlays, the sudo-directory guard is a deterrent within the agent's
 * own uid, not a hard boundary; installations that need one set `components.enabled: false`.
 */
export interface ComponentPolicy { enabled?: boolean; sources?: string[] }
export const DEFAULT_COMPONENT_SOURCES = ["https://git.vanillacore.net/harness/plugins", "https://github.com/hayate-agent/plugins"];
const ASSET = "hayate-overlay.tar.gz";
const TAG = /^overlay-v\d+\.\d+\.\d+$/;
const MAX_ARCHIVE = 8 * 1024 * 1024, MAX_UNPACKED = 32 * 1024 * 1024, MAX_FILES = 2000;
const MAX_ATTEMPTS = 2;

export interface CatalogEntry {
  /** Entry points relative to the archive root, in load order. */
  plugins: string[];
  /** Configuration a component needs: created as a forced overlay when the installation has none. */
  configs?: Record<string, { defaults: Record<string, unknown>; release: string[] }>;
  help: string;
}
export const COMPONENT_CATALOG: Record<string, CatalogEntry> = {
  "agent-link": {
    help: "Outbound AgentLink: attaches this agent to a central Hayate WebUI (credentials, workspace, agent-link/outbound)",
    plugins: ["credentials/index.mjs", "workspace/index.mjs", "agent-link/outbound.mjs"],
    configs: { "agent-link-outbound.json": {
      defaults: { relays: [], capabilities: ["projects", "streams", "messages", "activity"], projects: {}, shareStandalone: true },
      release: ["relays"] } },
  },
};

export function validateComponentPolicy(value: unknown): asserts value is ComponentPolicy | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !["enabled", "sources"].includes(k))) throw Error("Invalid components configuration");
  const policy = value as ComponentPolicy;
  if (policy.enabled !== undefined && typeof policy.enabled !== "boolean") throw Error("components.enabled must be a boolean");
  if (policy.sources !== undefined && (!Array.isArray(policy.sources) || policy.sources.some(s => typeof s !== "string" || !validSource(s)))) throw Error("components.sources must be HTTPS repository URLs");
}
function validSource(value: string): boolean {
  try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash && /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(u.pathname); }
  catch { return false; }
}

interface InstalledComponent {
  name: string; release: string; source: string; sha256: string; dir: string;
  plugins: string[]; files: Record<string, string>; by: string; at: string;
  /** Starts not yet confirmed (any state); disabled at MAX_ATTEMPTS. */
  attempts: number; state: "pending" | "active" | "disabled";
  /** Install transaction id: a journal with this id belongs to a committed install. */
  tx: string;
}
interface Record_ { version: 1; components: Record<string, InstalledComponent>; mac?: string }

/** Minimal ustar/pax reader: regular files and directories only, strict names, bounded size. */
export function untar(archive: Buffer): Map<string, Buffer> {
  if (archive.length > MAX_ARCHIVE) throw Error("Component archive too large");
  const data = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED });
  const files = new Map<string, Buffer>();
  let offset = 0, paxPath: string | undefined;
  const field = (start: number, length: number) => data.subarray(offset + start, offset + start + length).toString("utf8").replace(/\0.*$/s, "");
  while (offset + 512 <= data.length) {
    if (data.subarray(offset, offset + 512).every(b => b === 0)) break;
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > data.length) throw Error("Corrupt component archive");
    const body = data.subarray(offset + 512, offset + 512 + size);
    const prefix = field(345, 155);
    let name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = undefined;
    if (type === "x") {
      for (const record of body.toString("utf8").split("\n")) { const m = /^\d+ path=(.*)$/.exec(record); if (m) paxPath = m[1]; }
    } else if (type === "g") { /* global pax header: no names */ }
    else if (type === "5") { /* directories are implied by files */ }
    else if (type === "0") {
      name = name.replace(/^\.\//, "");
      if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(name) || name.split("/").some(p => p === "." || p === "..")) throw Error(`Unsafe component archive member: ${JSON.stringify(name)}`);
      if (files.has(name) || files.size >= MAX_FILES) throw Error("Invalid component archive");
      files.set(name, Buffer.from(body));
    } else throw Error("Component archives may contain regular files only");
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export class Components {
  readonly dir: string;
  private readonly recordFile: string;
  private readonly keyFile: string;
  /** Pre-install configuration snapshots; present only while an install transaction is open. */
  private readonly journalFile: string;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly home: string, private readonly policy: () => ComponentPolicy, private readonly opts: {
    fetch?: typeof fetch; now?: () => Date; overlays?: ConfigOverlays; log?: (m: string) => void; syncDir?: (dir: string) => Promise<void>;
  } = {}) {
    this.dir = path.join(home, "components");
    this.recordFile = path.join(home, "sudo", "components.json");
    this.journalFile = path.join(home, "sudo", "components.journal.json");
    // Any other overlay mutation first settles an open install journal (rollback or discard), so a
    // later rollback can never overwrite an update acknowledged meanwhile; unsettleable: refused.
    opts.overlays?.setSettlement(() => this.recoverJournal());
    this.keyFile = path.join(home, "sudo", "components.key");
  }
  get enabled(): boolean { return this.policy().enabled !== false; }
  get sources(): string[] { return this.policy().sources ?? DEFAULT_COMPONENT_SOURCES; }
  /** Directory fsync (injectable for fault tests). */
  /** Transaction boundaries need a real directory fsync: an unsupported one is an error, never success. */
  private syncDirectory(dir: string): Promise<void> { return (this.opts.syncDir ?? syncDirStrict)(dir); }
  private serial<T>(work: () => Promise<T>): Promise<T> { const run = this.queue.catch(() => {}).then(work); this.queue = run; return run; }
  private log(m: string) { (this.opts.log ?? (x => console.error(`[components] ${x}`)))(m); }

  private async key(create: boolean): Promise<Buffer | undefined> {
    let text: string | undefined;
    try { const h = await open(this.keyFile, constants.O_RDONLY | constants.O_NOFOLLOW); try { text = await h.readFile("utf8"); } finally { await h.close(); } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (text !== undefined) {
      const stat = await lstat(this.keyFile);
      if (!stat.isFile() || stat.mode & 0o007 || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw Error("Unsafe component key");
      if (stat.mode & 0o070) await chmod(this.keyFile, 0o600); // Kubernetes fsGroup
      const key = Buffer.from(text.trim(), "base64url");
      if (key.length !== 32) throw Error("Invalid component key");
      return key;
    }
    if (!create) return undefined;
    await mkdirDurable(path.dirname(this.keyFile));
    const key = randomBytes(32);
    await writeFileDurable(this.keyFile, key.toString("base64url"), 0o600);
    return key;
  }
  private sign(key: Buffer, components: Record_["components"]): string {
    const canonical = JSON.stringify(Object.keys(components).sort().map(name => {
      const c = components[name]!;
      return [name, c.release, c.source, c.sha256, c.dir, c.plugins, Object.keys(c.files).sort().map(f => [f, c.files[f]]), c.by, c.at, c.attempts, c.state, c.tx];
    }));
    return createHmac("sha256", key).update(`hayate-components\0${canonical}`).digest("base64url");
  }
  /** Verified record; a tampered or unsigned record installs nothing. */
  private async read(): Promise<Record_["components"]> {
    try { return await this.readStrict(); }
    catch (error) {
      if (!(error instanceof Unverifiable)) throw error;
      this.log(`${error.message}; no components loaded`);
      return {};
    }
  }
  /**
   * Verified record; `{}` only when there is none. A present but unverifiable record (malformed,
   * bad signature, unusable key) throws `Unverifiable`: transaction decisions never read it as absent.
   */
  private async readStrict(): Promise<Record_["components"]> {
    let text: string;
    try { text = await readFile(this.recordFile, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
    const key = await this.key(false).catch(() => undefined);
    if (!key) throw new Unverifiable("component record present but its key is unusable");
    let parsed: Record_;
    try { parsed = JSON.parse(text); } catch { throw new Unverifiable("component record unparseable"); }
    if (parsed?.version !== 1 || !parsed.components || typeof parsed.components !== "object" || Array.isArray(parsed.components) || typeof parsed.mac !== "string" ||
      !Object.entries(parsed.components).every(([name, c]) => wellFormed(name, c))) throw new Unverifiable("component record malformed");
    const expected = Buffer.from(this.sign(key, parsed.components)), actual = Buffer.from(parsed.mac);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Unverifiable("component record signature invalid");
    return parsed.components;
  }
  private async write(components: Record_["components"]): Promise<void> {
    const key = await this.key(true);
    // Unsettled until written durably: a failed write may be visible but not durable; every later
    // state change first makes the visible record durable (settleJournal) before acting on it.
    this.recordUnsynced = true;
    await writeFileDurable(this.recordFile, JSON.stringify({ version: 1, components, mac: this.sign(key!, components) }, null, 2) + "\n", 0o600, undefined, dir => this.syncDirectory(dir));
    this.recordUnsynced = false;
  }
  private recordUnsynced = false;

  private async writeJournal(tx: string, states: Map<string, Snapshot>): Promise<void> {
    const key = await this.key(true), body = JSON.stringify({ tx, states: [...states] });
    const mac = createHmac("sha256", key!).update(`hayate-components-journal\0${body}`).digest("base64url");
    await writeFileDurable(this.journalFile, JSON.stringify({ version: 1, body, mac }) + "\n", 0o600, undefined, dir => this.syncDirectory(dir));
  }
  /**
   * Durable journal removal: the deletion survives power loss before any later state change (a
   * resurrected journal of a committed install would otherwise restore its pre-install snapshot).
   */
  private async dropJournal(): Promise<void> {
    // Unsettled until the directory sync succeeded: recovery retries it before any state change.
    this.journalUnsynced = true;
    await rm(this.journalFile, { force: true });
    await this.syncDirectory(path.dirname(this.journalFile));
    this.journalUnsynced = false;
  }
  private journalUnsynced = false;
  /**
   * Rolls back an install interrupted between its configuration step and its record (crash, failed
   * rollback): restores the journaled configuration. Throws when that is not possible (fail closed).
   */
  private recoverJournal(): Promise<void> {
    // Read, decision, restore and durable removal under one overlay hold: a concurrent settlement
    // cannot remove the journal and apply an update between this decision and its replay.
    return this.opts.overlays ? this.opts.overlays.transaction(() => this.settleJournal()) : this.settleJournal();
  }
  private async settleJournal(): Promise<void> {
    // A deletion not yet durable could be undone by power loss: settle it first (throws: fail closed).
    if (this.journalUnsynced) { await this.syncDirectory(path.dirname(this.journalFile)); this.journalUnsynced = false; }
    // Same for a record write that failed after becoming visible (e.g. its directory sync failed).
    if (this.recordUnsynced) { await this.syncDirectory(path.dirname(this.recordFile)); this.recordUnsynced = false; }
    let text: string;
    try { text = await readFile(this.journalFile, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const key = await this.key(false);
    const parsed = JSON.parse(text) as { version?: number; body?: string; mac?: string };
    if (!key || parsed.version !== 1 || typeof parsed.body !== "string" || typeof parsed.mac !== "string") throw Error("invalid component journal");
    const expected = Buffer.from(createHmac("sha256", key).update(`hayate-components-journal\0${parsed.body}`).digest("base64url")), actual = Buffer.from(parsed.mac);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw Error("component journal signature invalid");
    const journal = JSON.parse(parsed.body) as { tx: string; states: [string, Snapshot][] };
    // Committed (the record carries this transaction): the configuration belongs to it; only the journal is stale.
    // Strict: an unverifiable record decides nothing (throws: fail closed, journal kept).
    if (Object.values(await this.readStrict()).some(c => c.tx === journal.tx)) {
      // The record may be visible but not yet durable (its directory sync failed): make it durable
      // before discarding the journal that could otherwise roll its configuration back (throws: kept).
      await this.syncDirectory(path.dirname(this.recordFile));
      await this.dropJournal(); return;
    }
    if (!this.opts.overlays) throw Error("Configuration overlays unavailable");
    const overlays = this.opts.overlays;
    // Inside the caller's hold; after a failure every later mutation settles this journal first.
    for (const [file, state] of journal.states) await overlays.restore(file, state);
    this.log("rolled back the configuration of an interrupted component install");
    await this.dropJournal();
  }

  async status(): Promise<{ name: string; release: string; sha256: string; state: string; plugins: string[] }[]> {
    return Object.values(await this.read()).map(c => ({ name: c.name, release: c.release, sha256: c.sha256, state: c.state, plugins: c.plugins }));
  }

  private async resolveLatest(source: string): Promise<string> {
    const f = this.opts.fetch ?? fetch, u = new URL(source);
    const [owner, repo] = u.pathname.slice(1).split("/");
    const api = u.hostname === "github.com" ? `https://api.github.com/repos/${owner}/${repo}/releases?per_page=20` : `${u.origin}/api/v1/repos/${owner}/${repo}/releases?limit=20`;
    const response = await f(api, { signal: AbortSignal.timeout(30_000), headers: { "user-agent": "hayate-agent-components/1" } });
    if (!response.ok) throw Error(`Release lookup failed: HTTP ${response.status}`);
    const releases = await response.json() as { tag_name?: string; draft?: boolean; prerelease?: boolean }[];
    const tag = Array.isArray(releases) ? releases.find(r => !r.draft && !r.prerelease && TAG.test(r.tag_name ?? ""))?.tag_name : undefined;
    if (!tag) throw Error("No published overlay release found");
    return tag;
  }

  /** Superadmin only (the command enforces it). Installs a catalog component; takes effect at the next start. */
  install(name: string, options: { release?: string; sha256?: string; source?: string; relay?: string; by: string }): Promise<InstalledComponent> {
    return this.serial(async () => {
      if (!this.enabled) throw Error("Component installation is disabled in this installation (components.enabled: false)");
      const entry = COMPONENT_CATALOG[name];
      if (!entry) throw Error(`Unknown component ${JSON.stringify(name)} (known: ${Object.keys(COMPONENT_CATALOG).join(", ")})`);
      const source = options.source ?? this.sources[0]!;
      if (!this.sources.includes(source)) throw Error(`Source not trusted by this installation: ${source}`);
      if (options.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(options.sha256)) throw Error("sha256 must be 64 hex digits");
      let relay: string | undefined;
      if (options.relay !== undefined) {
        const u = new URL(options.relay);
        if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash) throw Error("Relay must be an HTTPS origin");
        relay = u.origin;
      }
      const release = !options.release || options.release === "latest" ? await this.resolveLatest(source) : options.release;
      if (!TAG.test(release)) throw Error("Release must be an overlay-vX.Y.Z tag or latest");
      const f = this.opts.fetch ?? fetch;
      const response = await f(`${source}/releases/download/${release}/${ASSET}`, { signal: AbortSignal.timeout(120_000), headers: { "user-agent": "hayate-agent-components/1" } });
      if (!response.ok) throw Error(`Component download failed: HTTP ${response.status}`);
      const archive = await boundedBody(response, MAX_ARCHIVE);
      const digest = sha(archive);
      if (options.sha256 && digest !== options.sha256) throw Error("Component archive integrity mismatch (sha256)");
      const files = untar(archive);
      for (const plugin of entry.plugins) if (!files.has(plugin)) throw Error(`Release ${release} lacks ${plugin}`);
      // An open journal from an earlier interrupted install is rolled back first; otherwise its
      // snapshot (the true previous state) would be overwritten by the interrupted state.
      await this.recoverJournal();
      const hashes: Record<string, string> = {};
      for (const [file, body] of files) hashes[file] = sha(body);
      const tx = randomBytes(12).toString("base64url");
      // Existing directories are never modified before the commit. The installed directory of the
      // same archive is reused when intact; otherwise a fresh, uniquely named directory is created.
      const recorded = (await this.readStrict())[name];
      const reusable = recorded && recorded.sha256 === digest && await this.verify({ ...recorded, files: hashes });
      const dirName = reusable ? recorded.dir : `${release}-${digest.slice(0, 12)}-${randomBytes(4).toString("hex")}`;
      const target = path.join(this.dir, dirName);
      let created = false;
      if (!reusable) {
        const stage = `${target}.stage`;
        await mkdirDurable(this.dir);
        try {
          // Crash-durable before the record can reference it: every file and directory is synced,
          // then the stage is published by rename and its parent synced.
          const dirs = new Set<string>([stage]);
          for (const [file, body] of files) {
            const dir = path.dirname(path.join(stage, file));
            await mkdir(dir, { recursive: true, mode: 0o700 });
            for (let d = dir; d.startsWith(stage); d = path.dirname(d)) dirs.add(d);
            const h = await open(path.join(stage, file), "wx", 0o600);
            try { await h.writeFile(body); await h.sync(); } finally { await h.close(); }
          }
          for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await this.syncDirectory(dir);
          await rename(stage, target);
          await this.syncDirectory(this.dir);
        } catch (error) { await rm(stage, { recursive: true, force: true }).catch(() => {}); throw error; }
        created = true;
      }
      // Configuration the component needs: never touch an installation file; create a forced
      // overlay for released keys and, without an installation file, the component defaults.
      // Transactional: snapshots are journaled durably before the first change; the signed record
      // carrying `tx` is the commit point. Before it, a failure restores the snapshots exactly and a
      // crash is rolled back at the next start.
      const configFiles = Object.keys(entry.configs ?? {});
      if (configFiles.length && !this.opts.overlays) throw Error("Configuration overlays unavailable");
      // Snapshot to commit/rollback holds the overlay queue: no concurrent overlay update can be lost.
      const transact = <T>(work: () => Promise<T>) => this.opts.overlays ? this.opts.overlays.transaction(work) : work();
      return transact(async () => {
      const before = new Map<string, Snapshot>();
      for (const file of configFiles) before.set(file, await this.opts.overlays!.snapshot(file));
      if (before.size) await this.writeJournal(tx, before);
      let previous: InstalledComponent | undefined, installed!: InstalledComponent;
      try {
      for (const [file, config] of Object.entries(entry.configs ?? {})) {
        if (!this.opts.overlays) throw Error("Configuration overlays unavailable");
        const base = await this.opts.overlays.baseExists(file);
        const keys = base ? config.release : Object.keys(config.defaults);
        await this.opts.overlays.force(file, keys, options.by);
        const current = await this.opts.overlays.read(file).catch(() => ({} as Record<string, unknown>));
        // Reinstall keeps every value already configured; defaults fill only missing keys.
        const values: Record<string, unknown> = base ? {} : Object.fromEntries(Object.entries(config.defaults).filter(([key]) => !Object.hasOwn(current, key)));
        if (relay && file === "agent-link-outbound.json") {
          const relays = Array.isArray(current.relays) ? current.relays as { origin?: string }[] : [];
          values.relays = relays.some(r => r?.origin === relay) ? relays : [...relays, { origin: relay }];
        }
        if (Object.keys(values).length) await this.opts.overlays.set(file, values);
      }
      const components = await this.readStrict();
      installed = { name, release, source, sha256: digest, dir: dirName, plugins: entry.plugins, files: hashes,
        by: options.by, at: (this.opts.now ?? (() => new Date()))().toISOString(), attempts: 0, state: "pending", tx };
      previous = components[name];
      components[name] = installed;
      try { await this.write(components); } // commit point
      catch (error) {
        // Publication is uncertain (e.g. renamed into place, then the directory sync failed): the
        // record on disk decides. Carrying this transaction means committed: never roll back.
        let onDisk: Record_["components"];
        try { onDisk = await this.readStrict(); }
        catch (readError) {
          // Unknown outcome: neither commit nor roll back. Keep directory, configuration and journal
          // (the next start decides from the record) and stop applying forced releases meanwhile.
          this.opts.overlays?.suspendForced();
          throw new UncertainInstall(`Component ${name} install outcome unknown (${error instanceof Error ? error.message : error}; record unreadable: ${readError instanceof Error ? readError.message : readError}); restart to settle it`);
        }
        if (!Object.values(onDisk).some(c => c.tx === tx)) throw error;
        // Visible, but durable only after its directory sync: until then the journal stays.
        try { await this.syncDirectory(path.dirname(this.recordFile)); }
        catch (syncError) {
          this.opts.overlays?.suspendForced();
          throw new UncertainInstall(`Component ${name} install not yet durable (${syncError instanceof Error ? syncError.message : syncError}); restart to settle it`);
        }
        this.log(`component record of ${name} published despite a write error: ${error instanceof Error ? error.message : error}`);
      }
      } catch (error) {
        if (error instanceof UncertainInstall) throw error;
        let restored = true;
        for (const [file, state] of before) await this.opts.overlays!.restore(file, state).catch(e => {
          restored = false;
          this.log(`restoring ${file} after a failed install of ${name} failed: ${e instanceof Error ? e.message : e}`);
        });
        // Fail closed: if the previous configuration could not be restored, no forced release applies
        // in this process; the journal stays and the next start rolls back again.
        if (!restored) this.opts.overlays!.suspendForced();
        else await this.dropJournal().catch(() => {});
        // Only the fresh directory of this run; existing ones were never touched.
        if (created) await rm(target, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      // Committed: cleanup failures never roll back (a stale journal of a committed tx is just removed later).
      await this.dropJournal().catch(e => this.log(`component journal cleanup failed: ${e instanceof Error ? e.message : e}`));
      const replaced = previous;
      if (replaced && replaced.dir !== dirName) await rm(path.join(this.dir, replaced.dir), { recursive: true, force: true }).catch(() => {});
      return installed;
      });
    });
  }

  /** Withdraws the configuration releases a catalog component forces; independent releases stay. Idempotent. */
  private async withdrawConfig(name: string): Promise<void> {
    for (const [file, config] of Object.entries(COMPONENT_CATALOG[name]?.configs ?? {}))
      await this.opts.overlays?.unforce(file, [...new Set([...config.release, ...Object.keys(config.defaults)])]);
  }

  /**
   * Withdraws the forced releases first, then the record: a failure leaves the component recorded,
   * so a retry completes it. Also withdraws releases left without a record.
   */
  remove(name: string): Promise<boolean> {
    return this.serial(async () => {
      // Settle an open journal first: a stale journal must never restore releases after a removal.
      await this.recoverJournal();
      // Verify the record before any change: an unverifiable record changes nothing (throws).
      const components = await this.readStrict();
      const forced = (await this.opts.overlays?.forcedKeys() ?? {});
      const hadForced = Object.keys(COMPONENT_CATALOG[name]?.configs ?? {}).some(file => forced[file]?.length);
      const previous = components[name];
      // Not recorded: only orphaned releases to withdraw.
      if (!previous) { await this.withdrawConfig(name); return hadForced; }
      // Commit point first: the durable record without the component. A crash or failure after it
      // leaves only orphaned releases, which startup reconciliation withdraws; before it, nothing changed.
      delete components[name];
      try { await this.write(components); }
      catch (error) {
        let onDisk: Record_["components"];
        try { onDisk = await this.readStrict(); }
        catch { this.opts.overlays?.suspendForced(); throw error; } // undecided: fail closed
        if (onDisk[name]) throw error; // not committed: nothing changed
        try { await this.syncDirectory(path.dirname(this.recordFile)); } // visible: durable before acting on it
        catch (syncError) { this.opts.overlays?.suspendForced(); throw syncError; }
      }
      await this.withdrawConfig(name).catch(error => {
        // Removed; the releases are withdrawn at the latest by the next start's reconciliation.
        this.opts.overlays?.suspendForced();
        throw new Error(`Component ${name} removed, but its configuration releases could not be withdrawn yet (${error instanceof Error ? error.message : error}); they are withdrawn at the next start`);
      });
      await rm(path.join(this.dir, previous.dir), { recursive: true, force: true }).catch(() => {});
      return true;
    });
  }

  private async verify(c: InstalledComponent): Promise<boolean> {
    const root = path.join(this.dir, c.dir);
    if (!/^overlay-v\d+\.\d+\.\d+-[a-f0-9]{12}(-[a-f0-9]{8})?$/.test(c.dir)) return false;
    for (const [file, digest] of Object.entries(c.files)) {
      try {
        const h = await open(path.join(root, file), constants.O_RDONLY | constants.O_NOFOLLOW);
        try { if (sha(await h.readFile()) !== digest) return false; } finally { await h.close(); }
      } catch { return false; }
    }
    const present = await listFiles(root).catch(() => undefined);
    return !!present && present.every(f => Object.hasOwn(c.files, f));
  }

  /**
   * Entry points to load after the installation's own plugins. An entry already configured by the
   * installation (same `<dir>/<file>` suffix) is skipped: it would register the same services twice.
   */
  /**
   * Forced configuration releases exist only together with a recorded component. Releases left by a
   * crash or a failed rollback between the two writes (or under a tampered record) are withdrawn.
   */
  private async reconcile(components: Record_["components"]): Promise<void> {
    const forced = await this.opts.overlays?.forcedKeys();
    if (!forced) return;
    for (const [name, entry] of Object.entries(COMPONENT_CATALOG)) {
      if (components[name] || !Object.keys(entry.configs ?? {}).some(file => forced[file]?.length)) continue;
      this.log(`withdrawing configuration releases of ${name}: no installed component owns them`);
      await this.withdrawConfig(name);
    }
  }

  startupPlugins(configured: readonly string[]): Promise<string[]> {
    return this.serial(async () => {
      // Fail closed: if the record cannot be read or orphaned releases cannot be withdrawn, no
      // forced release applies in this process (and no component loads).
      // Fail closed: unresolved recovery loads no component and applies no forced release. The
      // journal is settled before the record is read, so loading and reconciliation see its outcome.
      let components: Record_["components"];
      try { await this.recoverJournal(); components = await this.readStrict(); await this.reconcile(components); }
      catch (e) {
        this.opts.overlays?.suspendForced();
        this.log(`component recovery failed; components not loaded, forced configuration releases suspended: ${e instanceof Error ? e.message : e}`);
        return [];
      }
      if (!this.enabled) return [];
      const result: string[] = [];
      let changed = false;
      for (const c of Object.values(components)) {
        if (c.state === "disabled") continue;
        // Every start counts until confirmed, also for a component that once worked (a later
        // configuration change or conflict must not crash-loop the agent either).
        const entries = c.plugins.filter(plugin => !configured.some(p => p.replace(/\\/g, "/").endsWith(`/${plugin}`) || p === plugin));
        // Fully provided by the installation: nothing of the component starts, nothing can fail.
        if (!entries.length) continue;
        if (c.attempts >= MAX_ATTEMPTS) {
          c.state = "disabled"; changed = true;
          this.log(`component ${c.name} (${c.release}) failed to start ${c.attempts} times; disabled. Reinstall or /component remove ${c.name}`);
          continue;
        }
        if (!await this.verify(c)) { this.log(`component ${c.name} (${c.release}) failed its integrity check; not loaded`); continue; }
        c.attempts++; changed = true;
        for (const plugin of entries) result.push(path.join(this.dir, c.dir, plugin));
      }
      if (changed) {
        try { await this.write(components); }
        catch (e) {
          // The start count could not be recorded durably: load nothing, apply no forced release.
          this.opts.overlays?.suspendForced();
          this.log(`component start could not be recorded; components not loaded, forced configuration releases suspended: ${e instanceof Error ? e.message : e}`);
          return [];
        }
      }
      return result;
    });
  }

  /** After the plugins loaded successfully: pending components are active. */
  confirmStartup(): Promise<void> {
    return this.serial(async () => {
      // Like every record change: settle an open journal first (throws: unconfirmed, fail closed).
      await this.recoverJournal();
      const components = await this.readStrict();
      let changed = false;
      for (const c of Object.values(components)) if (c.state !== "disabled" && c.attempts > 0) { c.state = "active"; c.attempts = 0; changed = true; }
      if (changed) await this.write(components);
    });
  }
}

class UncertainInstall extends Error {}
class Unverifiable extends Error {}

type Snapshot = Awaited<ReturnType<ConfigOverlays["snapshot"]>>;

function wellFormed(name: string, c: unknown): c is InstalledComponent {
  if (!c || typeof c !== "object" || Array.isArray(c)) return false;
  const v = c as Record<string, unknown>;
  const str = (k: string) => typeof v[k] === "string";
  return v.name === name && ["release", "source", "sha256", "dir", "by", "at", "tx"].every(str) &&
    Array.isArray(v.plugins) && v.plugins.every(p => typeof p === "string") &&
    !!v.files && typeof v.files === "object" && !Array.isArray(v.files) && Object.values(v.files).every(h => typeof h === "string") &&
    Number.isSafeInteger(v.attempts) && ["pending", "active", "disabled"].includes(v.state as string);
}

/** Reads a response body, aborting as soon as it exceeds `limit` bytes (never buffers more). */
async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw Error("Component archive too large");
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(), chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); throw Error("Component archive too large"); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await listFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
    else throw Error("Unexpected component file type");
  }
  return out;
}
