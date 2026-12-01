import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { lstat, open, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { mkdirDurable, syncDirStrict, writeFileDurable } from "./durable.js";

/**
 * Optional superadmin ("sudo") level, authenticated by TOTP (RFC 6238, SHA-1, 6 digits, 30 s).
 *
 * The secret lives in `<home>/sudo/totp.json` (0600) or, for container/IaC setups, in the
 * read-only file named by HAYATE_SUDO_TOTP_FILE. Enrollment, re-display and rotation happen only
 * in a local terminal (`hayate-agent sudo ...`). Elevation (`/sudo <code>`) is accepted only from
 * authentic operator channel input, so a model that somehow reads the secret still cannot elevate
 * itself: it cannot author operator channel messages. Without an enrolled secret the level does
 * not exist and every operator holds superadmin authority.
 */
export const SUDO_SESSION_MS = 15 * 60_000;
const STEP_MS = 30_000, MAX_FAILURES = 5, LOCK_MS = 15 * 60_000;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export interface SudoSecret { version: 1; secret: string; issuedAt: number; generation: string }

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = value << 8 | byte; bits += 8;
    while (bits >= 5) { out += BASE32[value >>> bits - 5 & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32[value << 5 - bits & 31];
  return out;
}
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  if (!/^[A-Z2-7]+$/.test(clean)) throw Error("Invalid base32 secret");
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    value = value << 5 | BASE32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push(value >>> bits - 8 & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
/** RFC 6238 TOTP for one 30 s step. */
export function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, "0");
}
export function otpauthUri(secret: string, account: string, issuer = "Hayate Agent"): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

/** Identity of the actual secret: elevations, claims and replay state bind to this, so replacing the
 * secret (also with an unchanged generation label) invalidates everything derived from it. */
export const secretBinding = (s: SudoSecret) => createHmac("sha256", "hayate-sudo-binding").update(`${s.generation}\0${s.secret}`).digest("hex").slice(0, 32);
/** External files may hold just the base32 secret (simple IaC); generation then follows the secret. */
function parseSecret(raw: string): SudoSecret | undefined {
  try {
    const base = raw.replace(/\s/g, "").toUpperCase();
    const parsed: SudoSecret = raw.startsWith("{") ? JSON.parse(raw) : { version: 1, secret: base, issuedAt: 0,
      generation: createHmac("sha256", "hayate-sudo-generation").update(base).digest("hex").slice(0, 32) };
    return validSecret(parsed) ? parsed : undefined;
  } catch { return undefined; }
}
const validSecret = (s: SudoSecret) => !!s && s.version === 1 && typeof s.secret === "string" && /^[A-Z2-7]{32,}$/.test(s.secret) &&
  Number.isSafeInteger(s.issuedAt) && typeof s.generation === "string" && /^[a-f0-9]{32}$/.test(s.generation);

export class SudoStore {
  readonly file: string;
  readonly external: boolean;
  private readonly usedFile: string;
  constructor(readonly home: string, env: NodeJS.ProcessEnv = process.env) {
    const configured = env.HAYATE_SUDO_TOTP_FILE?.trim();
    this.external = !!configured;
    this.file = configured ? path.resolve(configured) : path.join(home, "sudo", "totp.json");
    this.usedFile = path.join(home, "sudo", "used.json");
    this.enrolledFile = path.join(home, "sudo-enrolled");
  }
  /** Enrollment marker, outside the secret directory: written by setup, removed only by `sudo disable`.
   * A missing secret while it exists means "configured but broken" - fail closed, not open. */
  readonly enrolledFile: string;
  private enrolledSync(): boolean {
    try { lstatSync(this.enrolledFile); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  }
  /** Directory that agent tools must never read (defense in depth; elevation is ingress-bound). */
  get protectedPaths(): string[] { return [...new Set([path.join(this.home, "sudo"), this.file, this.enrolledFile])]; }
  async read(): Promise<SudoSecret | undefined> {
    let handle;
    // Kubernetes Secret volume entries are symlinks into ..data; only the internal file refuses links.
    try { handle = await open(this.file, this.external ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      // A missing internal file means "not set up"; a missing configured external file is an error (fail closed).
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !this.external) return undefined;
      throw error;
    }
    try {
      const stat = await handle.stat();
      // Kubernetes Secret mounts are symlinked and group-readable by fsGroup; only the internal file is owner-checked.
      if (!stat.isFile() || stat.size > 4096 || !this.external && (stat.mode & 0o077 ||
          typeof process.getuid === "function" && stat.uid !== process.getuid())) throw Error("Unsafe sudo secret file");
      const parsed = parseSecret((await handle.readFile("utf8")).trim());
      if (!parsed) throw Error("Invalid sudo secret file");
      return parsed;
    } finally { await handle.close(); }
  }
  /** Synchronous, fail-closed "configured" for commit boundaries: anything but a missing internal file counts. */
  configuredSync(): boolean {
    if (this.external || this.enrolledSync()) return true;
    try { lstatSync(this.file); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  }
  /** Synchronous binding of the current secret (commit boundaries); undefined if absent/unreadable. */
  bindingSync(): string | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(this.file, this.external ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 4096 || !this.external && (stat.mode & 0o077 ||
          typeof process.getuid === "function" && stat.uid !== process.getuid())) return undefined;
      const parsed = parseSecret(readFileSync(fd, "utf8").trim());
      return parsed ? secretBinding(parsed) : undefined;
    } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
  }
  /** Fail closed: an existing but unreadable/unsafe secret counts as configured (no elevation possible),
   * so a corrupted file never silently hands superadmin authority to every operator. */
  async configured(): Promise<boolean> {
    if (this.enrolledSync()) return true;
    try { return !!await this.read(); }
    // An explicitly configured external secret that is missing (e.g. unmounted) is configured, not absent.
    catch { return true; }
  }
  /** Migration for enrollments from before the marker: writes it when a valid internal secret exists.
   * Throws on failure - the caller (agent startup) must not continue without the fail-closed marker. */
  async migrateEnrollment(): Promise<void> {
    if (this.external || this.enrolledSync()) return;
    if (!await this.read()) return;
    await writeFileDurable(this.enrolledFile, `${new Date().toISOString()}\n`, 0o600, undefined, syncDirStrict);
  }
  /** Set up, but the secret is missing (deleted or lost): locked until recovered or disabled. */
  async broken(): Promise<boolean> { return !this.external && this.enrolledSync() && !await this.read().catch(() => ({} as SudoSecret)); }
  /** Create or replace the secret; old authenticator entries stop working immediately. */
  async issue(): Promise<SudoSecret> {
    if (this.external) throw Error("The sudo secret is managed externally (HAYATE_SUDO_TOTP_FILE); rotate it there");
    const secret: SudoSecret = { version: 1, secret: base32Encode(randomBytes(20)), issuedAt: Date.now(), generation: randomBytes(16).toString("hex") };
    await mkdirDurable(path.dirname(this.file));
    const dir = await lstat(path.dirname(this.file));
    if (!dir.isDirectory() || dir.isSymbolicLink() || dir.mode & 0o077) throw Error("Unsafe sudo directory");
    // Marker first: from now on a missing secret fails closed.
    await writeFileDurable(this.enrolledFile, `${new Date().toISOString()}\n`, 0o600, undefined, syncDirStrict);
    await writeFileDurable(this.file, `${JSON.stringify(secret)}\n`, 0o600, undefined, syncDirStrict);
    await this.dropClaims(secretBinding(secret));
    await rm(this.usedFile, { force: true });
    await rm(path.join(this.home, "sudo", "failures"), { recursive: true, force: true });
    return secret;
  }
  async disable(): Promise<void> {
    if (this.external) throw Error("The sudo secret is managed externally (HAYATE_SUDO_TOTP_FILE); remove it there");
    await rm(this.file, { force: true }); await this.dropClaims(); await rm(this.usedFile, { force: true });
    await rm(path.join(this.home, "sudo", "failures"), { recursive: true, force: true });
    // Marker last: only a completed disable returns to "every operator is superadmin".
    await rm(this.enrolledFile, { force: true }); await syncDirStrict(this.home);
  }
  /** Accepts the current code (±1 step clock skew) once; a used or older step is rejected. */
  async verify(code: string, now = Date.now()): Promise<SudoSecret | undefined> {
    // Serialized in-process; across processes (CLI vs agent) each step is claimed by an exclusive create.
    const run = this.verifying.catch(() => {}).then(() => this.verifyNow(code, now));
    this.verifying = run; return run;
  }
  private verifying: Promise<unknown> = Promise.resolve();
  private async verifyNow(code: string, now: number): Promise<SudoSecret | undefined> {
    const secret = await this.read().catch(() => undefined);
    if (!secret || !/^\d{6}$/.test(code)) return undefined;
    const current = Math.floor(now / STEP_MS), binding = secretBinding(secret);
    const used = await this.lastUsed(binding);
    for (const step of [current - 1, current, current + 1]) {
      if (step <= used) continue;
      if (timingSafeEqual(Buffer.from(totp(secret.secret, step)), Buffer.from(code))) {
        if (!await this.claim(binding, step)) return undefined;
        // A rotation between reading the secret and claiming (which may have removed old claims)
        // invalidates this verification: the code must belong to the secret that is current now.
        const after = await this.read().catch(() => undefined);
        if (!after || secretBinding(after) !== binding) return undefined;
        await this.markUsed(binding, step);
        return secret;
      }
    }
    return undefined;
  }
  private async lastUsed(generation: string): Promise<number> {
    try {
      const raw = JSON.parse(await readFile(this.usedFile, "utf8"));
      return raw?.generation === generation && Number.isSafeInteger(raw.step) ? raw.step : -1;
    } catch { return -1; }
  }
  private async dropClaims(keep?: string): Promise<void> {
    const dir = path.dirname(this.usedFile);
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const m = /^claim-([a-f0-9]{32})-\d+$/.exec(name);
      if (m && m[1] !== keep) await rm(path.join(dir, name), { force: true });
    }
  }
  /** Atomic single use: only one process can create the marker for a (generation, step). */
  private async claim(generation: string, step: number): Promise<boolean> {
    const dir = path.dirname(this.usedFile);
    await mkdirDurable(dir);
    try { const handle = await open(path.join(dir, `claim-${generation}-${step}`), "wx", 0o600); try { await handle.sync(); } finally { await handle.close(); } }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    // The claim must be durable before the code is accepted: a crash can never re-enable it.
    await syncDirStrict(dir);
    // Only this generation's expired steps; other generations are removed by issue()/disable() alone,
    // so a verifier that started before a rotation can never delete a current-generation claim.
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const m = /^claim-([a-f0-9]{32})-(\d+)$/.exec(name);
      if (m && m[1] === generation && Number(m[2]) < step - 4) await rm(path.join(dir, name), { force: true });
    }
    return true;
  }
  private async markUsed(generation: string, step: number): Promise<void> {
    await writeFileDurable(this.usedFile, JSON.stringify({ generation, step }), 0o600, undefined, syncDirStrict);
  }
}

/** Deterrent, NOT a security boundary: it refuses obvious agent tool access to the secret (literal
 * paths and the variable name) so the agent does not stumble into it. A shell can always reach it
 * indirectly. The actual protection is that elevation is bound to authentic operator channel input,
 * which the model cannot author, so knowing the secret does not let the agent elevate itself. */
export function sudoSecretAccess(tool: string, input: unknown, protectedPaths: string[]): boolean {
  void tool;
  const text = JSON.stringify(input ?? "");
  return protectedPaths.some(p => text.includes(p)) || /(^|[\/"'\s~])sudo[\/]+(totp|used)\.json/.test(text) ||
    /HAYATE_SUDO_TOTP_FILE/.test(text);
}

/** Per-conversation, per-sender elevation; invalidated by expiry, `/sudo off`, rotation or disable. */
export class SudoSessions {
  private readonly active = new Map<string, { until: number; generation: string; id: string }>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly store: SudoStore, private readonly now: () => number = Date.now) {}
  private key(sessionKey: string, sender: string) { return `${sessionKey}\0${sender}`; }
  /** Failures are durable, append-only marker files (one exclusive create per failure, never rewritten):
   * concurrent processes cannot lose a failure and there is no lock to break. Survives restart. */
  private get failureDir() { return path.join(this.store.home, "sudo", "failures"); }
  private actorId(actor: string) { return createHmac("sha256", "hayate-sudo-actor").update(actor).digest("hex").slice(0, 24); }
  private async failureTimes(actor: string): Promise<number[]> {
    const id = this.actorId(actor), now = this.now(), times: number[] = [];
    for (const name of await readdir(this.failureDir).catch(() => [] as string[])) {
      const m = /^([a-f0-9]{24})-(\d+)-[a-f0-9-]{36}$/.exec(name);
      if (!m) continue;
      const time = Number(m[2]);
      // Kept for two windows: a lock triggered by the newest failure may rest on failures up to 15 min older.
      if (time <= now - 2 * LOCK_MS) { await rm(path.join(this.failureDir, name), { force: true }); continue; }
      if (m[1] === id) times.push(time);
    }
    return times.sort((a, b) => a - b);
  }
  private async recordFailure(actor: string): Promise<void> {
    await mkdirDurable(this.failureDir);
    const handle = await open(path.join(this.failureDir, `${this.actorId(actor)}-${this.now()}-${randomUUID()}`), "wx", 0o600);
    try { await handle.sync(); } finally { await handle.close(); }
    await syncDirStrict(this.failureDir);
  }
  private async clearFailures(actor: string): Promise<void> {
    const id = this.actorId(actor);
    for (const name of await readdir(this.failureDir).catch(() => [] as string[]))
      if (name.startsWith(`${id}-`)) await rm(path.join(this.failureDir, name), { force: true });
  }
  /** MAX_FAILURES failures within LOCK_MS trigger a lock that lasts LOCK_MS from the triggering failure. */
  async locked(sender: string): Promise<number> {
    const times = await this.failureTimes(sender), now = this.now();
    let until = 0;
    for (let i = MAX_FAILURES - 1; i < times.length; i++)
      if (times[i]! - times[i - MAX_FAILURES + 1]! < LOCK_MS && times[i]! + LOCK_MS > now) until = Math.max(until, times[i]! + LOCK_MS);
    return until;
  }
  elevate(sessionKey: string, sender: string, code: string): Promise<{ ok: true; until: number } | { ok: false; reason: "locked" | "invalid" | "unconfigured"; until?: number }> {
    const run = this.queue.catch(() => {}).then(() => this.elevateNow(sessionKey, sender, code));
    this.queue = run; return run;
  }
  /** Verify a code under the durable failure lockout without elevating (local CLI management). */
  check(actor: string, code: string): Promise<{ ok: true; secret: SudoSecret } | { ok: false; reason: "locked" | "invalid" | "unconfigured"; until?: number }> {
    const run = this.queue.catch(() => {}).then(() => this.checkNow(actor, code));
    this.queue = run; return run;
  }
  private async checkNow(sender: string, code: string): Promise<{ ok: true; secret: SudoSecret } | { ok: false; reason: "locked" | "invalid" | "unconfigured"; until?: number }> {
    if (!await this.store.configured()) return { ok: false, reason: "unconfigured" };
    const lockedUntil = await this.locked(sender);
    if (lockedUntil) return { ok: false, reason: "locked", until: lockedUntil };
    const secret = await this.store.verify(code.trim(), this.now());
    if (!secret) {
      await this.recordFailure(sender);
      const until = await this.locked(sender);
      return until ? { ok: false, reason: "locked", until } : { ok: false, reason: "invalid" };
    }
    await this.clearFailures(sender);
    return { ok: true, secret };
  }
  private async elevateNow(sessionKey: string, sender: string, code: string): Promise<{ ok: true; until: number } | { ok: false; reason: "locked" | "invalid" | "unconfigured"; until?: number }> {
    const checked = await this.checkNow(sender, code);
    if (!checked.ok) return checked;
    const until = this.now() + SUDO_SESSION_MS;
    this.active.set(this.key(sessionKey, sender), { until, generation: secretBinding(checked.secret), id: randomUUID() });
    return { ok: true, until };
  }
  /** Identity of the currently active elevation (changes with every /sudo), or undefined. */
  async elevation(sessionKey: string, sender: string | undefined): Promise<string | undefined> {
    return await this.elevated(sessionKey, sender) ? this.active.get(this.key(sessionKey, sender!))?.id : undefined;
  }
  end(sessionKey: string, sender: string): boolean { return this.active.delete(this.key(sessionKey, sender)); }
  /** Valid only for the same conversation and sender, before expiry and while the secret generation is unchanged. */
  async elevated(sessionKey: string, sender: string | undefined): Promise<number> {
    if (!sender) return 0;
    const entry = this.active.get(this.key(sessionKey, sender));
    if (!entry) return 0;
    const secret = await this.store.read().catch(() => undefined);
    if (entry.until <= this.now() || !secret || secretBinding(secret) !== entry.generation) {
      this.active.delete(this.key(sessionKey, sender)); return 0;
    }
    return entry.until;
  }
  /** Synchronous: is sudo configured (fail closed)? For commit boundaries of non-elevated authority. */
  configuredSync(): boolean { return this.store.configuredSync(); }
  /** Synchronous identity of the active elevation for commit boundaries. */
  elevationSync(sessionKey: string, sender: string | undefined): string | undefined {
    if (!sender) return undefined;
    const entry = this.active.get(this.key(sessionKey, sender));
    // Also re-reads the secret synchronously: a rotation/replacement/disable ends the elevation here too.
    return entry && entry.until > this.now() && this.store.bindingSync() === entry.generation ? entry.id : undefined;
  }
  /** Synchronous view for hot paths; the generation is re-checked by `elevated()` on each command. */
  elevatedSync(sessionKey: string, sender: string | undefined): boolean {
    if (!sender) return false;
    const entry = this.active.get(this.key(sessionKey, sender));
    return !!entry && entry.until > this.now();
  }
}
