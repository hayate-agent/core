import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, unlink, readdir, rmdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { syncDirStrict, writeFileDurable } from "./durable.js";
import { PartitionedJson } from "./partitioned-json.js";
import { RowEncodingCache } from "./ledger-rows.js";
import { readRegular } from "./session-state-storage.js";

/**
 * Exchangeable ledger storage. One writer (home lock + the owning store's queue).
 * A ledger is one JSON document whose top-level arrays named in `arrays` are row
 * collections. Core ships the partitioned-json engine; other engines are connector
 * modules (e.g. the SQLite connector in the Plugins repository) implementing
 * LedgerBackend. Core owns the authority protocol for every connector:
 * - `file` is the partitioned index, or a pointer naming the connector that owns the ledger;
 * - a pointer is only published after the connector committed a document;
 * - a migration (or a fresh ledger) writes a durable intent first; a connector commit
 *   carries the intent's source marker, so a crash between commit and pointer resolves
 *   to the connector exactly when it continues the current file bytes;
 * - without pointer or matching intent a connector's data is never authoritative.
 */
export interface LedgerStorage {
  reclaim: boolean;
  load(): Promise<Record<string, unknown> | undefined>;
  save(document: Record<string, unknown>, publishUnchanged?: boolean): Promise<void>;
  assertWritable(): void;
  preserveLegacy(): Promise<void>;
  reclaimUnreferenced(): Promise<number>;
  /** Encoded size of the last saved snapshot (header + rows), 0 before the first save. */
  readonly encodedBytes: number;
}

/** Connector contract (module export `createLedgerBackend(file, arrays)`). */
export interface LedgerBackend {
  /** Committed state, fully verified; undefined when nothing was committed. Throws on damage. */
  read(): Promise<{ document: Record<string, unknown>; marker?: string } | undefined>;
  /** Atomic, durable when resolved. Core encodes rows (cached per unchanged row): `header`
   * is the document without collections, each collection lists its stored units in order
   * as exact JSON text with its SHA-256. `marker` (if given) replaces the stored marker.
   * Reject with `rolledBack: true` only when the committed state is provably unchanged. */
  write(snapshot: LedgerSnapshot, marker?: string): Promise<void>;
  /** Stable identity of the underlying storage (e.g. the database file). Two backends with
   * the same location are the same ledger: no migration, never a removal. */
  readonly location?: string;
  /** Remove all stored data (after another engine took over). */
  remove?(): Promise<void>;
  /** Housekeeping (vacuum/checkpoint). */
  compact?(): Promise<void>;
}
export interface LedgerSnapshot {
  header: Record<string, unknown>;
  /** Stored units per collection; with chunk > 1 a unit is a JSON array of up to `chunk` rows. */
  collections: { name: string; chunk: number; rows: { raw: string; hash: string }[] }[];
}
export type LedgerBackendFactory = (file: string, arrays: Readonly<Record<string, number>>) => LedgerBackend;
export type LedgerStorageFactory = (file: string, arrays: Readonly<Record<string, number>>) => LedgerStorage;
/** `engine`: "partitioned-json" or a connector module spec (path relative to home or file: URL). */
export interface LedgerStorageOptions { engine?: string; factory?: LedgerStorageFactory }

export const LEDGER_POINTER_FORMAT = "hayate-ledger-engine";
export const DEFAULT_LEDGER_ENGINE = "partitioned-json";
const FRESH = "fresh";
const hashOf = (raw: string) => createHash("sha256").update(raw).digest("hex");
const intentFile = (file: string) => `${file}.engine-intent`;
const pointerBytes = (engine: string, location?: string) =>
  `${JSON.stringify({ format: LEDGER_POINTER_FORMAT, version: 1, engine, ...(location === undefined ? {} : { location }) })}\n`;
/** Callers read ENOENT as "no ledger yet". Once a pointer or intent names a connector, any
 * failure (missing module, missing data) is damage and must never carry that code. */
async function asDamage<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw Error(`Ledger connector unavailable: ${(error as Error).message}`);
  }
}

/** Canonical module file of a connector spec (aliases like "./x" vs "x" or symlinks are one connector). */
export function connectorKey(engine: string, home: string): string {
  const file = engine.startsWith("file:") ? fileURLToPath(engine) : path.resolve(home, engine);
  try { return realpathSync(file); } catch { return file; }
}

const connectors = new Map<string, Promise<LedgerBackendFactory>>();
/** Load a connector module once. Trusted operator configuration, like plugins. */
export function loadLedgerConnector(engine: string, home: string): Promise<LedgerBackendFactory> {
  const file = connectorKey(engine, home);
  let loading = connectors.get(file);
  if (!loading) {
    loading = (async () => {
      const module = await import(pathToFileURL(file).href) as { createLedgerBackend?: unknown; default?: unknown };
      const create = module.createLedgerBackend ?? module.default;
      if (typeof create !== "function") throw Error(`Ledger storage connector ${engine} exports no createLedgerBackend`);
      return (target: string, arrays: Readonly<Record<string, number>>) => {
        const backend = (create as LedgerBackendFactory)(target, { ...arrays });
        for (const method of ["read", "write"] as const)
          if (typeof backend?.[method] !== "function") throw Error(`Ledger storage connector ${engine} lacks ${method}()`);
        return backend;
      };
    })();
    loading.catch(() => connectors.delete(file));
    connectors.set(file, loading);
  }
  return loading;
}

/** Resolve the configured engine once at startup (connector modules are loaded here). */
export async function resolveLedgerStorage(spec: { engine?: string } | undefined, home: string): Promise<LedgerStorageOptions> {
  const engine = spec?.engine;
  if (engine === undefined || engine === DEFAULT_LEDGER_ENGINE) return engine === undefined ? {} : { engine };
  const backend = await loadLedgerConnector(engine, home);
  return { engine, factory: (file, arrays) => new ConnectorLedgerStorage(file, arrays, engine, backend(file, arrays)) };
}

export function ledgerStorageFactory(options?: LedgerStorageOptions): LedgerStorageFactory {
  if (options?.factory) return options.factory;
  if (options?.engine !== undefined && options.engine !== DEFAULT_LEDGER_ENGINE)
    throw Error(`Ledger storage engine "${options.engine}" is a connector; resolve it with resolveLedgerStorage`);
  return (file, arrays) => new PartitionedLedgerStorage(file, arrays);
}

type Authority =
  | { kind: "file"; raw?: string; staleIntent: boolean }
  | { kind: "connector"; raw?: string; engine: string; location?: string; backend: LedgerBackend; document: Record<string, unknown>; pointer: boolean; staleIntent: boolean };

/** Which representation owns `file` now. Read-only. */
async function authority(file: string, arrays: Readonly<Record<string, number>>, connector?: { engine: string; backend: LedgerBackend }): Promise<Authority> {
  let raw: string | undefined;
  try { raw = await readRegular(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const home = path.dirname(file);
  // The configured connector serves records naming its module (any alias) or its storage
  // location, so a relocated module copy works even after the old module is gone.
  const backendFor = async (engine: string, location?: unknown) => connector &&
    (connectorKey(connector.engine, home) === connectorKey(engine, home) ||
      (typeof location === "string" && connector.backend.location === location))
    ? connector.backend : (await loadLedgerConnector(engine, home))(file, arrays);
  let intent: { engine?: unknown; source?: unknown; nonce?: unknown; location?: unknown; committed?: unknown } | undefined;
  try { intent = JSON.parse(await readRegular(intentFile(file))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // A matching intent wins over the current file (index or another connector's pointer):
  // its connector committed a newer generation continuing exactly these bytes. The marker
  // pairs the source bytes with a per-migration nonce, so older data can never match.
  // Core writes only well-formed intents; anything else is damage, never "stale".
  if (intent !== undefined && (!intent || typeof intent !== "object" || Array.isArray(intent) ||
      typeof intent.engine !== "string" || !intent.engine || typeof intent.nonce !== "string" || !intent.nonce ||
      typeof intent.source !== "string" || !/^(?:fresh|[a-f0-9]{64})$/.test(intent.source) ||
      (intent.location !== undefined && (typeof intent.location !== "string" || !intent.location)) ||
      (intent.committed !== undefined && intent.committed !== true)))
    throw Error("Invalid ledger migration intent");
  if (intent && intent.source === (raw === undefined ? FRESH : hashOf(raw))) {
    const { backend, state } = await asDamage(async () => {
      const backend = await backendFor(intent!.engine as string, intent!.location);
      return { backend, state: await backend.read() };
    });
    if (state && state.marker === `${intent.source}:${intent.nonce}`)
      return { kind: "connector", raw, engine: intent.engine as string, location: backend.location, backend, document: state.document, pointer: false, staleIntent: false };
    // "committed" is written only after the connector commit: its data must exist now.
    if (intent.committed === true) throw Error("Missing committed ledger document");
  }
  const parsed = raw === undefined ? undefined : JSON.parse(raw);
  if (parsed?.format === LEDGER_POINTER_FORMAT) {
    if (parsed.version !== 1 || typeof parsed.engine !== "string" || !parsed.engine ||
        (parsed.location !== undefined && (typeof parsed.location !== "string" || !parsed.location))) throw Error("Invalid ledger engine pointer");
    const { backend, state } = await asDamage(async () => {
      const backend = await backendFor(parsed.engine, parsed.location);
      return { backend, state: await backend.read() };
    });
    // A pointer is only ever published after a commit: no document is damage, never an empty ledger.
    if (!state) throw Error("Missing committed ledger document");
    return { kind: "connector", raw, engine: parsed.engine, location: backend.location, backend, document: state.document, pointer: true, staleIntent: intent !== undefined };
  }
  return { kind: "file", raw, staleIntent: intent !== undefined };
}

/** Read-only document access for maintenance, whatever engine owns the ledger. */
export async function readLedgerDocument(file: string, arrays: Readonly<Record<string, number>>): Promise<Record<string, unknown> | undefined> {
  const found = await authority(file, arrays);
  if (found.kind === "connector") return found.document;
  if (found.raw === undefined) return undefined;
  const parsed = JSON.parse(found.raw);
  return parsed.format === "hayate-partitioned-json" ? parsed.document : parsed;
}

/** Finish an interrupted publication: the connector committed under a matching intent but its
 * pointer was not written. Every writer does this at load, before starting its own migration,
 * so there is never more than one recovery path to preserve. Returns the new file bytes. */
async function finishPublication(file: string, engine: string, location?: string): Promise<string> {
  const bytes = pointerBytes(engine, location);
  await writeFileDurable(file, bytes, 0o600, undefined, syncDirStrict);
  await removeIntent(file);
  return bytes;
}

async function removeIntent(file: string): Promise<void> {
  try { await unlink(intentFile(file)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  await syncDirStrict(path.dirname(file));
}

/** Default engine (content-addressed row files + atomic index). Also takes a ledger over
 * from a connector (operator switched back): reads it, publishes its own index, then
 * removes the connector's data. */
export class PartitionedLedgerStorage extends PartitionedJson implements LedgerStorage {
  private source?: { backend: LedgerBackend };
  private started = false;
  constructor(file: string, private readonly rows: Readonly<Record<string, number>>) { super(file, rows); }
  override async load(): Promise<Record<string, unknown> | undefined> {
    this.started = true;
    const found = await authority(this.file, this.rows);
    if (found.kind === "connector") {
      if (!found.pointer) await finishPublication(this.file, found.engine, found.location);
      else if (found.staleIntent) await removeIntent(this.file);
      this.source = { backend: found.backend };
      this.adoptExternal();
      return found.document;
    }
    // The file is authoritative: a leftover intent is stale. The writer retires it before it
    // publishes anything, so no later generation can reproduce its source bytes.
    if (found.staleIntent) await removeIntent(this.file);
    return super.load();
  }
  override async preserveLegacy(): Promise<void> { if (!this.started) await this.load(); return super.preserveLegacy(); }
  override async save(document: Record<string, unknown>, publishUnchanged = false): Promise<void> {
    if (!this.started) await this.load();
    await super.save(document, publishUnchanged || !!this.source);
    if (this.source) {
      // Committed: the index replaced the pointer, the connector's data is unreferenced.
      const { backend } = this.source;
      this.source = undefined;
      if (this.reclaim) await backend.remove?.().catch(error => console.warn(`[ledger] superseded connector data removal deferred: ${(error as Error).message}`));
    }
  }
}

export class LedgerEncoder {
  private readonly encodings = new RowEncodingCache<{ raw: string; hash: string; bytes: number }>();
  encodedBytes = 0;
  constructor(private readonly arrays: Readonly<Record<string, number>>) {}
  /** Encode synchronously (before any await) with the per-row cache: unchanged rows reuse
   * their exact bytes and hash, so a commit costs only the rows that changed. */
  encode(document: Record<string, unknown>): LedgerSnapshot {
    const header = { ...document };
    const collections: LedgerSnapshot["collections"] = [];
    let bytes = 0;
    for (const [name, chunk] of Object.entries(this.arrays)) {
      const values = header[name];
      delete header[name];
      if (values === undefined) continue;
      if (!Array.isArray(values)) throw Error(`Invalid partition array ${name}`);
      const rows: { raw: string; hash: string }[] = [];
      for (let i = 0; i < values.length; i += chunk) {
        const value = chunk === 1 ? values[i] : values.slice(i, i + chunk);
        const id = chunk === 1 && value && typeof value === "object" ? (value as { id?: unknown }).id : undefined;
        const slot = typeof id === "string" ? `${name}\u0000id\u0000${id}` : `${name}\u0000at\u0000${i}`;
        let encoded = this.encodings.lookup(slot, value);
        if (!encoded) { const raw = `${JSON.stringify(value)}\n`; encoded = { raw, hash: hashOf(raw), bytes: Buffer.byteLength(raw) }; this.encodings.store(slot, value, encoded); }
        rows.push({ raw: encoded.raw, hash: encoded.hash });
        bytes += encoded.bytes;
      }
      collections.push({ name, chunk, rows });
    }
    this.encodings.sweep();
    const raw = JSON.stringify(header);
    this.encodedBytes = bytes + Buffer.byteLength(raw);
    return { header: JSON.parse(raw), collections };
  }
}

/** Ledger owned by a connector backend, with Core's pointer/intent authority protocol. */
export class ConnectorLedgerStorage implements LedgerStorage {
  reclaim = false;
  encodedBytes = 0;
  private fenced = false;
  private initialized = false;
  private pointer = false;
  /** Migration source (file or another connector) until the first commit. */
  private source?: { raw?: string; partitioned?: PartitionedJson; backend?: LedgerBackend };
  private readonly encoder: LedgerEncoder;
  constructor(readonly file: string, private readonly arrays: Readonly<Record<string, number>>,
    readonly engine: string, private readonly backend: LedgerBackend) { this.encoder = new LedgerEncoder(arrays); }

  async load(): Promise<Record<string, unknown> | undefined> {
    this.initialized = true;
    const found = await authority(this.file, this.arrays, { engine: this.engine, backend: this.backend });
    if (found.kind === "connector") {
      const home = path.dirname(this.file);
      const same = found.backend === this.backend || connectorKey(found.engine, home) === connectorKey(this.engine, home) ||
        (found.location !== undefined && found.location === this.backend.location);
      if (same) {
        // Our own storage (possibly under another alias/path): (re)publish our pointer when the
        // publication was interrupted or names the alias. Never a migration, never a removal.
        if (!found.pointer || found.raw !== pointerBytes(this.engine, this.backend.location)) {
          await this.publishPointer();
          await removeIntent(this.file);
        } else if (found.staleIntent) await removeIntent(this.file);
        this.pointer = true;
        if (this.reclaim) await this.removeParts();
        return found.document;
      }
      // Crash after another connector's commit, before its pointer: finish that publication first.
      const raw = found.pointer ? found.raw : await finishPublication(this.file, found.engine, found.location);
      if (found.pointer && found.staleIntent) await removeIntent(this.file);
      this.source = { raw, backend: found.backend };
      return found.document;
    }
    if (found.staleIntent) await removeIntent(this.file);
    if (found.raw === undefined) { this.source = {}; return undefined; }
    const partitioned = new PartitionedJson(this.file, this.arrays);
    this.source = { raw: found.raw, partitioned };
    return partitioned.load();
  }

  assertWritable(): void { if (this.fenced) throw Error("Ledger storage publication uncertain; restart required"); }

  async preserveLegacy(): Promise<void> {
    this.assertWritable();
    if (!this.initialized) await this.load();
    await this.source?.partitioned?.preserveLegacy();
  }

  /** Test seam: pointer publication (atomic replace + strict directory fsync). */
  publishPointer(): Promise<void> { return writeFileDurable(this.file, pointerBytes(this.engine, this.backend.location), 0o600, undefined, syncDirStrict); }

  async save(document: Record<string, unknown>, _publishUnchanged = false): Promise<void> {
    this.assertWritable();
    const snapshot = this.encoder.encode(document);
    await this.publish(snapshot);
    this.encodedBytes = this.encoder.encodedBytes;
  }

  /** A host journal supplies independently cached sections of one atomic document. */
  async publish(snapshot: LedgerSnapshot): Promise<void> {
    this.assertWritable();
    if (!this.initialized) await this.load();
    this.assertWritable();
    if (this.pointer) return this.write(snapshot);
    // Migration or fresh ledger: intent first, then commit with its marker, then the pointer.
    const source = this.source?.raw === undefined ? FRESH : hashOf(this.source.raw), nonce = randomUUID();
    const location = this.backend.location;
    const intent = (committed: boolean) => writeFileDurable(intentFile(this.file),
      `${JSON.stringify({ engine: this.engine, source, nonce, ...(location === undefined ? {} : { location }), ...(committed ? { committed } : {}) })}\n`,
      0o600, undefined, syncDirStrict);
    await intent(false);
    await this.write(snapshot, `${source}:${nonce}`);
    // Committed: record it (missing data is damage from now on), then publish. A failure here
    // is uncertain for the caller's memory; fence it.
    try { await intent(true); await this.publishPointer(); }
    catch (error) { this.fenced = true; throw error; }
    this.pointer = true;
    const previous = this.source;
    this.source = undefined;
    await removeIntent(this.file).catch(error => console.warn(`[ledger] intent removal deferred: ${(error as Error).message}`));
    if (this.reclaim) {
      await this.removeParts();
      if (previous?.backend) await previous.backend.remove?.().catch(error => console.warn(`[ledger] superseded connector data removal deferred: ${(error as Error).message}`));
    }
  }

  private async write(snapshot: LedgerSnapshot, marker?: string): Promise<void> {
    try { await this.backend.write(snapshot, marker); }
    catch (error) {
      // Only a provable rollback keeps this writer's view valid.
      if ((error as { rolledBack?: unknown })?.rolledBack !== true) this.fenced = true;
      throw error;
    }
  }

  /** Row payload files of a migrated partitioned ledger; unreferenced once the pointer is published. */
  private async removeParts(): Promise<void> {
    const dir = `${this.file}.parts`;
    try {
      // Only this process's own real directory: never follow a symlink into foreign files.
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink() || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
        console.warn("[ledger] partition reclaim skipped: unsafe parts directory");
        return;
      }
      for (const name of await readdir(dir)) if (/^[a-f0-9]{64}\.json$|\.tmp$/.test(name)) await unlink(path.join(dir, name)).catch(() => {});
      await rmdir(dir).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[ledger] partition reclaim deferred: ${(error as Error).message}`);
    }
  }

  async reclaimUnreferenced(): Promise<number> {
    if (!this.initialized) await this.load();
    if (!this.pointer) return 0;
    await this.backend.compact?.();
    await this.removeParts();
    return 0;
  }
}
