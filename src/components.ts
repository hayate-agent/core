import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { mkdirDurable, writeFileDurable } from "./durable.js";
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
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly home: string, private readonly policy: () => ComponentPolicy, private readonly opts: {
    fetch?: typeof fetch; now?: () => Date; overlays?: ConfigOverlays; log?: (m: string) => void;
  } = {}) {
    this.dir = path.join(home, "components");
    this.recordFile = path.join(home, "sudo", "components.json");
    this.keyFile = path.join(home, "sudo", "components.key");
  }
  get enabled(): boolean { return this.policy().enabled !== false; }
  get sources(): string[] { return this.policy().sources ?? DEFAULT_COMPONENT_SOURCES; }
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
      return [name, c.release, c.source, c.sha256, c.dir, c.plugins, Object.keys(c.files).sort().map(f => [f, c.files[f]]), c.by, c.at, c.attempts, c.state];
    }));
    return createHmac("sha256", key).update(`hayate-components\0${canonical}`).digest("base64url");
  }
  /** Verified record; a tampered or unsigned record installs nothing. */
  private async read(): Promise<Record_["components"]> {
    let text: string;
    try { text = await readFile(this.recordFile, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
    const key = await this.key(false).catch(() => undefined);
    if (!key) return {};
    let parsed: Record_;
    try { parsed = JSON.parse(text); } catch { return {}; }
    if (parsed?.version !== 1 || !parsed.components || typeof parsed.components !== "object" || typeof parsed.mac !== "string") return {};
    const expected = Buffer.from(this.sign(key, parsed.components)), actual = Buffer.from(parsed.mac);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) { this.log("component record signature invalid; no components loaded"); return {}; }
    return parsed.components;
  }
  private async write(components: Record_["components"]): Promise<void> {
    const key = await this.key(true);
    await writeFileDurable(this.recordFile, JSON.stringify({ version: 1, components, mac: this.sign(key!, components) }, null, 2) + "\n", 0o600);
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
      const dirName = `${release}-${digest.slice(0, 12)}`;
      const target = path.join(this.dir, dirName), stage = `${target}.stage-${randomBytes(4).toString("hex")}`;
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await rm(stage, { recursive: true, force: true });
      const hashes: Record<string, string> = {};
      for (const [file, body] of files) {
        await mkdir(path.dirname(path.join(stage, file)), { recursive: true, mode: 0o700 });
        await writeFile(path.join(stage, file), body, { mode: 0o600, flag: "wx" });
        hashes[file] = sha(body);
      }
      // The directory name carries the archive digest: an existing, intact directory already holds
      // these exact bytes (e.g. the active install being reinstalled) and is never replaced.
      const reused = await this.verify({ dir: dirName, files: hashes } as InstalledComponent);
      // A damaged directory of the same name is moved aside (not deleted) until the new record is
      // committed, so a failure restores exactly the previous state.
      let created = false, aside: string | undefined;
      if (reused) await rm(stage, { recursive: true, force: true });
      else {
        aside = `${target}.previous-${randomBytes(4).toString("hex")}`;
        try { await rename(target, aside); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; aside = undefined; }
        await rename(stage, target); created = true;
      }
      // Configuration the component needs: never touch an installation file; create a forced
      // overlay for released keys and, without an installation file, the component defaults.
      // A failure before the record is written withdraws the releases of a first install again,
      // so no forced release can exist without a component that `/component remove` can withdraw.
      const previouslyInstalled = !!(await this.read())[name];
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
      const components = await this.read();
      installed = { name, release, source, sha256: digest, dir: dirName, plugins: entry.plugins, files: hashes,
        by: options.by, at: (this.opts.now ?? (() => new Date()))().toISOString(), attempts: 0, state: "pending" };
      previous = components[name];
      components[name] = installed;
      await this.write(components);
      } catch (error) {
        if (!previouslyInstalled) await this.withdrawConfig(name).catch(() => {});
        // Only a directory this run created; a reused one may be the active installation.
        if (created) {
          await rm(target, { recursive: true, force: true }).catch(() => {});
          if (aside) await rename(aside, target).catch(() => {});
        }
        throw error;
      }
      if (aside) await rm(aside, { recursive: true, force: true }).catch(() => {});
      const replaced = previous;
      if (replaced && replaced.dir !== dirName) await rm(path.join(this.dir, replaced.dir), { recursive: true, force: true }).catch(() => {});
      return installed;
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
      const forced = (await this.opts.overlays?.forcedKeys() ?? {});
      const hadForced = Object.keys(COMPONENT_CATALOG[name]?.configs ?? {}).some(file => forced[file]?.length);
      await this.withdrawConfig(name);
      const components = await this.read();
      const previous = components[name];
      if (!previous) return hadForced;
      delete components[name];
      await this.write(components);
      await rm(path.join(this.dir, previous.dir), { recursive: true, force: true }).catch(() => {});
      return true;
    });
  }

  private async verify(c: InstalledComponent): Promise<boolean> {
    const root = path.join(this.dir, c.dir);
    if (!/^overlay-v\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(c.dir)) return false;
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
  startupPlugins(configured: readonly string[]): Promise<string[]> {
    return this.serial(async () => {
      if (!this.enabled) return [];
      const components = await this.read();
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
      if (changed) await this.write(components);
      return result;
    });
  }

  /** After the plugins loaded successfully: pending components are active. */
  confirmStartup(): Promise<void> {
    return this.serial(async () => {
      const components = await this.read();
      let changed = false;
      for (const c of Object.values(components)) if (c.state !== "disabled" && c.attempts > 0) { c.state = "active"; c.attempts = 0; changed = true; }
      if (changed) await this.write(components);
    });
  }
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
