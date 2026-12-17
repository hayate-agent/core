import { createHash } from "node:crypto";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { mkdirDurable, writeFileDurable, writeFileDurableExclusive, syncDirStrict } from "./durable.js";
import { readRegular } from "./session-state-storage.js";
import { RowEncodingCache } from "./ledger-rows.js";

interface Reference { hash: string; key?: string; id?: string; sessionKey?: string; parent?: string; status?: string }
interface Index {
  format: "hayate-partitioned-json";
  version: 1;
  document: Record<string, unknown>;
  collections: Record<string, Reference[]>;
}
const hashOf = (raw: string) => createHash("sha256").update(raw).digest("hex");
const encode = (value: unknown) => `${JSON.stringify(value)}\n`;

/** One writer, under the host home lock and its owning store's transaction queue.
 * Immutable content-addressed payloads are fsynced BEFORE publishing one atomic
 * reference index. Orphans and prior generations are evidence, never authorities.
 * No fallback to stale legacy data or effect replay. Arrays retain exact order/presence.
 * Rows structurally unchanged since their last encoding reuse their bytes' hash.
 * With `reclaim` (exclusive home owner only), payloads that no committed index
 * references are removed after each successful publication and at load.
 */
export class PartitionedJson {
  private previous?: string;
  /** Encoded size of the last saved snapshot (index + row payloads). */
  encodedBytes = 0;
  private legacy?: string;
  private legacySuffix = "v1";
  private known = new Set<string>();
  private durable = new Map<string, string>();
  private fenced = false;
  private initialized = false;
  private readonly arrays: Readonly<Record<string, number>>;
  private readonly encodings = new RowEncodingCache<{ raw: string; hash: string; bytes: number }>();
  /** Payloads of the last committed index; only these may be pruned once superseded. */
  private committedPayloads?: Set<string>;
  reclaim = false;
  constructor(readonly file: string, arrays: Readonly<Record<string, number>>,
    private readonly write: typeof writeFileDurable = writeFileDurable) {
    this.arrays = { ...arrays };
    for (const [name, chunk] of Object.entries(this.arrays)) {
      if (!Number.isSafeInteger(chunk) || chunk < 1) throw Error(`Invalid partition chunk size for ${name}`);
    }
  }

  private blob(hash: string): string { return path.join(`${this.file}.parts`, `${hash}.json`); }
  private safePrivate(info: import("node:fs").Stats): boolean {
    const mode = info.mode & 0o7777;
    return info.isFile() && !info.isSymbolicLink() &&
      (typeof process.getuid !== "function" || info.uid === process.getuid()) &&
      (mode === 0o600 || (mode === 0o640 || mode === 0o660) &&
        typeof process.getgid === "function" &&
        [process.getgid(), ...(typeof process.getgroups === "function" ? process.getgroups() : [])].includes(info.gid));
  }

  /** fsGroup may broaden same-owner/authorized-group files on remount.
   * Hydration remains read-only; only the normal durable writer reseals them.
   */
  private async readPrivate(file: string, durable = false): Promise<string> {
    const handle = await open(file, (durable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!this.safePrivate(info)) throw Error("Unsafe partition file");
      const raw = await handle.readFile("utf8");
      if (durable) {
        if ((info.mode & 0o7777) !== 0o600) await handle.chmod(0o600);
        await handle.sync(); await syncDirStrict(path.dirname(file));
      }
      return raw;
    } finally { await handle.close(); }
  }

  private async identity(hash: string): Promise<string> {
    const info = await lstat(this.blob(hash));
    if (!this.safePrivate(info)) throw Error("Unsafe partition file");
    return JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode, info.uid]);
  }

  private async validateDirectory(): Promise<void> {
    const info = await lstat(`${this.file}.parts`);
    if (!info.isDirectory() || info.isSymbolicLink() || typeof process.getuid === "function" && info.uid !== process.getuid())
      throw Error("Unsafe partition directory");
  }

  async load(): Promise<Record<string, unknown> | undefined> {
    let raw: string;
    try { raw = await readRegular(this.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.initialized = true; return undefined; } throw error; }
    const parsed = JSON.parse(raw);
    if (parsed.format !== "hayate-partitioned-json") {
      this.legacy = raw;
      this.legacySuffix = parsed.version === 2 ? "v2" : "v1";
      this.initialized = true;
      return parsed;
    }
    try { await this.validateDirectory(); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      throw new Error("Missing partition directory", { cause });
    }
    if (parsed.version !== 1 || !parsed.document || typeof parsed.document !== "object" || Array.isArray(parsed.document) ||
        !parsed.collections || typeof parsed.collections !== "object" || Array.isArray(parsed.collections)) throw Error("Invalid partition index");
    const index = parsed as Index;
    const document = { ...index.document };
    const known = new Set<string>();
    for (const [name, refs] of Object.entries(index.collections)) {
      if (!Object.hasOwn(this.arrays, name) || Object.hasOwn(document, name) || !Array.isArray(refs)) throw Error("Invalid partition collection");
      const values: unknown[] = [];
      for (const ref of refs) {
        if (!ref || !/^[a-f0-9]{64}$/.test(ref.hash)) throw Error("Invalid partition reference");
        let content: string;
        try { content = await this.readPrivate(this.blob(ref.hash)); }
        catch (cause) { throw new Error(`Missing/unreadable partition ${ref.hash}`, { cause }); }
        if (hashOf(content) !== ref.hash) throw Error(`Partition checksum mismatch ${ref.hash}`);
        const value = JSON.parse(content);
        if (this.arrays[name]! > 1) {
          if (!Array.isArray(value) || value.length > this.arrays[name]!) throw Error("Invalid partition chunk");
          values.push(...value);
        } else values.push(value);
        known.add(ref.hash);
      }
      document[name] = values;
    }
    // Only adopt a fully verified generation. A missing shard must never look
    // like a missing ledger and silently start empty.
    this.previous = raw;
    if (document.version === 1) {
      this.legacy = raw;
      this.legacySuffix = "partition-v1";
    }
    this.known = known;
    this.committedPayloads = new Set(known);
    this.initialized = true;
    if (this.reclaim) {
      try { await this.sweep(known); }
      catch (error) { console.warn(`[partitions] startup reclaim deferred: ${(error as Error).message}`); }
    }
    return document;
  }

  /** Remove every payload the verified committed index does not reference: superseded
   * generations and stages of crashed writers. Exclusive home owner only. */
  private async sweep(keep: ReadonlySet<string>): Promise<number> {
    const dir = `${this.file}.parts`;
    let removed = 0;
    for (const name of await readdir(dir)) {
      const match = /^([a-f0-9]{64})\.json$/.exec(name);
      const stale = match ? !keep.has(match[1]!) : /\.tmp$/.test(name);
      if (!stale) continue;
      try { await unlink(path.join(dir, name)); removed++; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (match) { this.durable.delete(match[1]!); this.known.delete(match[1]!); }
    }
    if (removed) await syncDirStrict(dir);
    return removed;
  }

  /** Another engine owns the current file (a migration source): start a fresh generation
   * without treating that file as legacy evidence of this format. */
  adoptExternal(): void {
    this.previous = undefined; this.legacy = undefined; this.known = new Set(); this.committedPayloads = undefined; this.initialized = true;
  }

  assertWritable(): void {
    if (this.fenced) throw Error("Partition publication uncertain; restart required");
  }

  /** Byte-exact migration evidence must precede staging dependency or row shards. */
  async preserveLegacy(): Promise<void> {
    this.assertWritable();
    if (!this.initialized) await this.load();
    if (this.legacy === undefined) return;
    const backup = `${this.file}.legacy-${this.legacySuffix}`;
    try { await writeFileDurableExclusive(backup, this.legacy, undefined, syncDirStrict); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await this.readPrivate(backup, true) !== this.legacy) throw error;
      await syncDirStrict(path.dirname(backup));
    }
  }

  private async stageRows(payloads: Map<string, string>): Promise<void> {
    // Re-verify every already published payload of this generation, concurrently: a
    // deleted or replaced row is repaired or refused before the index names it again.
    const identities = new Map<string, string | undefined>();
    const hashes = [...payloads.keys()].filter(hash => this.known.has(hash));
    for (let i = 0; i < hashes.length; i += 64) {
      const batch = hashes.slice(i, i + 64);
      const results = await Promise.all(batch.map(hash => this.identity(hash).then(id => id, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined; throw error;
      })));
      batch.forEach((hash, index) => identities.set(hash, results[index]));
    }
    for (const [hash, raw] of payloads) {
      if (this.known.has(hash) && this.durable.get(hash) !== undefined && identities.get(hash) === this.durable.get(hash)) continue;
      if (this.known.has(hash)) {
        try {
          const identity = await this.identity(hash);
          if (this.durable.get(hash) !== identity) {
            if (await this.readPrivate(this.blob(hash), true) !== raw) throw Error("Existing partition checksum mismatch");
            await syncDirStrict(`${this.file}.parts`);
            this.durable.set(hash, await this.identity(hash));
          }
          continue;
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      if (this.write !== writeFileDurable) { await this.write(this.blob(hash), raw); continue; }
      try { await writeFileDurableExclusive(this.blob(hash), raw, undefined, syncDirStrict); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // Re-establish durability after a possible prior link/fsync failure.
        if (await this.readPrivate(this.blob(hash), true) !== raw) throw Error("Existing partition checksum mismatch");
        await syncDirStrict(`${this.file}.parts`);
      }
      this.durable.set(hash, await this.identity(hash));
    }
    await this.preserveLegacy();
  }

  async save(document: Record<string, unknown>, publishUnchanged = false): Promise<void> {
    this.assertWritable();
    // Build synchronously before any await: capture live state once, not mutable
    // references that can change while payload writes are in flight.
    const header = { ...document };
    const collections: Record<string, Reference[]> = {};
    const payloads = new Map<string, string>();
    let bytes = 0;
    for (const [name, chunk] of Object.entries(this.arrays)) {
      const values = header[name];
      delete header[name];
      if (values === undefined) continue;
      if (!Array.isArray(values)) throw Error(`Invalid partition array ${name}`);
      const refs: Reference[] = [];
      for (let i = 0; i < values.length; i += chunk) {
        const value = chunk === 1 ? values[i] : values.slice(i, i + chunk);
        const id = chunk === 1 && value && typeof value === "object" ? (value as { id?: unknown }).id : undefined;
        const slot = typeof id === "string" ? `${name}\u0000id\u0000${id}` : `${name}\u0000at\u0000${i}`;
        let encoded = this.encodings.lookup(slot, value);
        if (!encoded) {
          const raw = encode(value);
          encoded = { raw, hash: hashOf(raw), bytes: Buffer.byteLength(raw) };
          this.encodings.store(slot, value, encoded);
        }
        const { raw, hash } = encoded;
        const ref: Reference = { hash };
        if (chunk === 1 && value && typeof value === "object") {
          for (const key of ["key", "id", "sessionKey", "parent", "status"] as const) {
            if (typeof value[key] === "string") ref[key] = value[key];
          }
        }
        refs.push(ref);
        if (!payloads.has(hash)) bytes += encoded.bytes;
        payloads.set(hash, raw);
      }
      collections[name] = refs;
    }
    this.encodings.sweep();
    const index = encode({ format: "hayate-partitioned-json", version: 1, document: header, collections } satisfies Index);
    this.encodedBytes = bytes + Buffer.byteLength(index);
    if (!this.initialized) await this.load();
    if (index === this.previous && !publishUnchanged) return;
    try { await lstat(path.dirname(this.file)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdirDurable(path.dirname(this.file));
    }
    try { await this.validateDirectory(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdirDurable(`${this.file}.parts`);
      await this.validateDirectory();
    }
    // Only the built-in atomic writer guarantees the pre-rename hook.
    // Prepare the index in parallel; the old index stays authoritative until
    // all referenced rows and the legacy backup have crossed their barriers.
    let published = false;
    try {
      const markPublished = () => { published = true; };
      if (this.write === writeFileDurable) {
        const staging = this.stageRows(payloads);
        const publication = this.write(this.file, index, 0o600, () => staging, syncDirStrict, markPublished);
        const [rows, manifest] = await Promise.allSettled([staging, publication]);
        if (rows.status === "rejected") throw rows.reason;
        if (manifest.status === "rejected") throw manifest.reason;
      } else {
        await this.stageRows(payloads);
        await this.write(this.file, index, 0o600, undefined, syncDirStrict, markPublished);
      }
    }
    catch (error) {
      // rename may have committed even if directory fsync subsequently failed.
      // Never let a stale in-memory generation overwrite that uncertain commit.
      if (published) this.fenced = true;
      if (this.write !== writeFileDurable) {
        let current: string | undefined;
        try { current = await readRegular(this.file); }
        catch (readError) { if ((readError as NodeJS.ErrnoException).code !== "ENOENT") this.fenced = true; }
        if (current !== (this.previous ?? this.legacy)) this.fenced = true;
      }
      throw error;
    }
    this.previous = index;
    this.legacy = undefined;
    this.known = new Set(Object.values(collections).flatMap(refs => refs.map(ref => ref.hash)));
    const superseded = this.committedPayloads;
    this.committedPayloads = new Set(this.known);
    if (this.reclaim && superseded) {
      // Committed: the previous generation's payloads that the new index no longer
      // references are unreachable. Housekeeping failure never fails the commit;
      // leftovers are swept at the next load.
      try { await this.prune(superseded); }
      catch (error) { console.warn(`[partitions] reclaim deferred: ${(error as Error).message}`); }
    }
  }

  private async prune(superseded: ReadonlySet<string>): Promise<void> {
    let removed = 0;
    for (const hash of superseded) {
      if (this.known.has(hash)) continue;
      try { await unlink(this.blob(hash)); removed++; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.durable.delete(hash);
    }
    // No directory fsync: an unlink lost to a crash only leaves an unreferenced
    // payload, which the next load sweeps. It never affects committed authority.
    void removed;
  }

  /** Offline/owner maintenance: remove all unreferenced payloads now. */
  async reclaimUnreferenced(): Promise<number> {
    if (!this.initialized) await this.load();
    if (this.previous === undefined) return 0;
    return this.sweep(this.committedPayloads ?? new Set());
  }
}
