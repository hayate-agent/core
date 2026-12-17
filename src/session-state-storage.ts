import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, lstat, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileDurableExclusive, syncDir } from "./durable.js";
import { isDeepStrictEqual } from "node:util";
import type { PersistedSession, PersistedState } from "./state.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const validHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
interface Shard {
  version: 1;
  key: string;
  session?: PersistedSession;
  activeTaskId?: string;
  pending?: PersistedState["pending"];
  outbox?: PersistedState["outbox"];
  subagents?: PersistedState["subagents"];
}
export interface StateManifest {
  version: 2;
  globals: Omit<PersistedState, "version" | "sessions" | "pending" | "outbox" | "subagents">;
  refs: Array<{ scope: string; revision: string }>;
  sessionOrder: string[];
  arrays: Array<"pending" | "outbox" | "subagents">;
  orders: Partial<Record<"pending" | "outbox" | "subagents", string[]>>;
}
export interface PreparedState { manifest: StateManifest; shards: Map<string, string> }

/** Structural mirror of the JSON-visible data of one shard. Strings are immutable in JS,
 * so the mirror shares them by reference: an unchanged shard is recognised in time
 * proportional to its node count, not to its (often megabyte-sized) text. */
class MirrorArray { constructor(readonly items: unknown[]) {} }
class MirrorObject { constructor(readonly keys: string[], readonly values: unknown[]) {} }
export const UNCACHEABLE = Symbol("uncacheable");
const plain = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "toJSON");
};
/** Mirror of exactly what JSON.stringify serialises; anything it cannot prove (class
 * instances, toJSON, bigint, symbols, functions, cycles) makes the shard uncacheable. */
export function mirror(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === undefined) return value;
  if (typeof value !== "object" || seen.has(value)) throw UNCACHEABLE;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.hasOwn(value, "toJSON")) throw UNCACHEABLE;
      return new MirrorArray(Array.from(value, item => mirror(item, seen)));
    }
    if (!plain(value)) throw UNCACHEABLE;
    const keys = Object.keys(value);
    return new MirrorObject(keys, keys.map(key => mirror((value as Record<string, unknown>)[key], seen)));
  } finally { seen.delete(value); }
}
/** True only if `value` serialises to exactly the same JSON as the mirrored value. */
export function same(cached: unknown, value: unknown): boolean {
  if (cached instanceof MirrorArray) {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || Object.hasOwn(value, "toJSON") || value.length !== cached.items.length) return false;
    for (let i = 0; i < value.length; i++) if (!same(cached.items[i], value[i])) return false;
    return true;
  }
  if (cached instanceof MirrorObject) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !plain(value)) return false;
    const keys = Object.keys(value);
    if (keys.length !== cached.keys.length) return false;
    for (let i = 0; i < keys.length; i++)
      if (keys[i] !== cached.keys[i] || !same(cached.values[i], (value as Record<string, unknown>)[keys[i]!])) return false;
    return true;
  }
  return Object.is(cached, value);
}
/** Per-scope encoding cache owned by one StateStore. Only a sound "unchanged" proof reuses
 * bytes; any doubt re-encodes. It never affects the published bytes, only their cost. */
export class ShardEncodingCache {
  private entries = new Map<string, { mirror: unknown; revision: string }>();
  private scopes = new Map<string, string>();
  scope(key: string): string {
    let scope = this.scopes.get(key);
    if (scope === undefined) { scope = digest(key); this.scopes.set(key, scope); }
    return scope;
  }
  /** Bytes are not retained (they would double the state in memory); an unchanged shard
   * that still has to be staged is simply encoded again. */
  encode(key: string, shard: Shard): { raw?: string; revision: string } {
    const cached = this.entries.get(key);
    if (cached && same(cached.mirror, shard)) return { revision: cached.revision };
    const raw = JSON.stringify(shard) + "\n", revision = digest(raw);
    try { this.entries.set(key, { mirror: mirror(shard), revision }); }
    catch (error) { if (error !== UNCACHEABLE) throw error; this.entries.delete(key); }
    return { raw, revision };
  }
  /** Drop scopes that are no longer part of the state. */
  retain(keys: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) if (!keys.has(key)) this.entries.delete(key);
    for (const key of this.scopes.keys()) if (!keys.has(key)) this.scopes.delete(key);
  }
}

/** Encode synchronously at the host capture boundary, before any I/O yields.
 * Task authority, inbox and outbox for a conversation share one immutable shard.
 * No model transcript is moved or rewritten. */
export function prepareSessionState(state: PersistedState, known: (relative: string) => boolean = () => false, cache?: ShardEncodingCache): PreparedState {
  const scopeOf = (key: string) => cache ? cache.scope(key) : digest(key);
  const { version, sessions, pending, outbox, subagents, ...globals } = state;
  if (version !== 1 || !Array.isArray(sessions)) throw Error("Invalid host state");
  const buckets = new Map<string, Shard>();
  const bucket = (key: string) => {
    if (typeof key !== "string" || !key) throw Error("Missing session state identity");
    if (!buckets.has(key)) buckets.set(key, { version: 1, key });
    return buckets.get(key)!;
  };
  const sessionOrder: string[] = [];
  for (const session of sessions) {
    const row = bucket(session.key);
    if (row.session) throw Error("Duplicate session state identity");
    // A current-task alias is not another copy of its full authority/evidence.
    const { task, ...rest } = session;
    const tasks = session.tasks;
    if (task && tasks?.filter(item => item.id === task.id).length === 1 && tasks.some(item => item.id === task.id && isDeepStrictEqual(item, task)))
      { row.session = { ...rest, tasks }; row.activeTaskId = task.id; }
    else row.session = session; // preserve inconsistent legacy data verbatim, never silently discard it
    sessionOrder.push(scopeOf(session.key));
  }
  for (const input of pending ?? []) (bucket(input.sessionKey).pending ??= []).push(input);
  for (const entry of outbox ?? []) (bucket(entry.sessionKey).outbox ??= []).push(entry);
  for (const record of subagents ?? []) (bucket(record.parent).subagents ??= []).push(record);
  const refs: StateManifest["refs"] = [];
  const shards = new Map<string, string>();
  for (const [key, shard] of buckets) {
    const encoded: { raw?: string; revision: string } = cache ? cache.encode(key, shard) : (() => { const raw = JSON.stringify(shard) + "\n"; return { raw, revision: digest(raw) }; })();
    const scope = scopeOf(key), revision = encoded.revision;
    const relative = `${scope}/${revision}.json`;
    refs.push({ scope, revision });
    if (!known(relative)) shards.set(relative, encoded.raw ?? JSON.stringify(shard) + "\n");
  }
  cache?.retain(new Set(buckets.keys()));
  const arrays: StateManifest["arrays"] = [];
  if (pending !== undefined) arrays.push("pending");
  if (outbox !== undefined) arrays.push("outbox");
  if (subagents !== undefined) arrays.push("subagents");
  const orders: StateManifest["orders"] = {};
  if (pending) orders.pending = pending.map(input => scopeOf(input.sessionKey));
  if (outbox) orders.outbox = outbox.map(entry => scopeOf(entry.sessionKey));
  if (subagents) orders.subagents = subagents.map(record => scopeOf(record.parent));
  return { manifest: { version: 2, globals: JSON.parse(JSON.stringify(globals)), refs, sessionOrder, arrays, orders }, shards };
}

export async function readRegular(file: string, privateFile = false, durable = false): Promise<string> {
  const handle = await open(file, (durable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || privateFile && ((stat.mode & 0o777) !== 0o600 || typeof process.getuid === "function" && stat.uid !== process.getuid())) throw Error("Session state is not a private regular file");
    const raw = await handle.readFile("utf8");
    if (durable) { await handle.sync(); await syncDir(path.dirname(file)); }
    return raw;
  } finally { await handle.close(); }
}
// Only the first use of a directory by this writer needs to establish the
// durability of its parent entry. Never infer that from mkdir returning EEXIST:
// a previous sync may have failed. Recheck type, owner and identity on reuse.
async function directory(dir: string, synced: Map<string, string>): Promise<void> {
  const stat = await lstat(dir, { bigint: true }).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    synced.delete(dir);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return lstat(dir, { bigint: true });
  });
  if (!stat.isDirectory() || stat.isSymbolicLink() || typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid()))
    throw Error("Unsafe session state directory");
  const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  if (stat.birthtimeNs > 0n && synced.get(dir) === identity) return;
  await syncDir(path.dirname(dir));
  synced.set(dir, identity);
}
async function parallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  // Bounded independent shard I/O; a session never rewrites another session's payload.
  const settled = await Promise.allSettled(Array.from({ length: Math.min(4, items.length) }, async () => {
    for (;;) { const index = next++; if (index >= items.length) return; await work(items[index]!); }
  }));
  const failed = settled.find(result => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

/** Immutable per-session revisions plus ONE small atomic publication manifest.
 * The manifest is a transaction commit fence, not a central session payload.
 * A crash before publication leaves the previous complete checkpoint authoritative. */
export class SessionStateStorage {
  private known = new Set<string>();
  private readonly synced = new Map<string, string>();
  constructor(readonly directory: string) {}
  has(relative: string): boolean { return this.known.has(relative); }
  async stage(prepared: PreparedState): Promise<void> {
    await directory(this.directory, this.synced);
    await parallel([...prepared.shards], async ([relative, raw]) => {
      if (this.known.has(relative)) return;
      const file = path.join(this.directory, relative);
      await directory(path.dirname(file), this.synced);
      try { await writeFileDurableExclusive(file, raw); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await readRegular(file, true, true) !== raw) throw error;
      }
      this.known.add(relative);
    });
  }
  async load(value: unknown): Promise<PersistedState> {
    const manifest = value as StateManifest;
    if (manifest?.version !== 2 || !manifest.globals || typeof manifest.globals !== "object" ||
        !Array.isArray(manifest.refs) || !Array.isArray(manifest.sessionOrder) || !Array.isArray(manifest.arrays) || !manifest.orders ||
        manifest.arrays.some(key => !["pending", "outbox", "subagents"].includes(key))) throw Error("Invalid session state manifest");
    const rows = new Map<string, Shard>();
    await parallel(manifest.refs, async ref => {
      if (!validHash(ref?.scope) || !validHash(ref?.revision)) throw Error("Invalid session state reference");
      const relative = `${ref.scope}/${ref.revision}.json`;
      const raw = await readRegular(path.join(this.directory, relative));
      if (digest(raw) !== ref.revision) throw Error("Session state checksum mismatch");
      const shard = JSON.parse(raw) as Shard;
      if (shard.version !== 1 || typeof shard.key !== "string" || digest(shard.key) !== ref.scope ||
          shard.session && shard.session.key !== shard.key ||
          shard.pending?.some(input => input.sessionKey !== shard.key) ||
          shard.outbox?.some(entry => entry.sessionKey !== shard.key) ||
          shard.subagents?.some(record => record.parent !== shard.key)) throw Error("Session state scope mismatch");
      rows.set(ref.scope, shard); this.known.add(relative);
    });
    if (rows.size !== manifest.refs.length || new Set(manifest.sessionOrder).size !== manifest.sessionOrder.length ||
        manifest.sessionOrder.some(scope => !validHash(scope) || !rows.get(scope)?.session) ||
        [...rows].some(([scope, row]) => row.session && !manifest.sessionOrder.includes(scope))) throw Error("Invalid session state membership");
    const sessions = manifest.sessionOrder.map(scope => {
      const row = rows.get(scope)!, session = row.session!;
      if (row.activeTaskId !== undefined) {
        const task = session.tasks?.find(task => task.id === row.activeTaskId);
        if (!task || session.task || session.tasks!.filter(item => item.id === row.activeTaskId).length !== 1) throw Error("Missing or conflicting active task reference");
        session.task = task;
      }
      return session;
    });
    if (new Set(manifest.arrays).size !== manifest.arrays.length) throw Error("Duplicate session array declaration");
    for (const key of ["pending", "outbox", "subagents"] as const)
      if (!manifest.arrays.includes(key) && [...rows.values()].some(row => row[key] !== undefined)) throw Error("Omitted committed session array");
    const state: PersistedState = { ...manifest.globals, version: 1, sessions };
    for (const key of manifest.arrays) {
      const order = manifest.orders[key];
      if (!Array.isArray(order)) throw Error("Missing session array order");
      const cursors = new Map<string, number>();
      const ordered = order.map(scope => {
        if (!validHash(scope)) throw Error("Invalid session array scope");
        const index = cursors.get(scope) ?? 0, item = rows.get(scope)?.[key]?.[index];
        if (!item) throw Error("Missing session array entry");
        cursors.set(scope, index + 1); return item;
      });
      if ([...rows].some(([scope, row]) => (row[key]?.length ?? 0) !== (cursors.get(scope) ?? 0))) throw Error("Unreferenced session array entry");
      (state as any)[key] = ordered;
    }
    return state;
  }
  /** Only obsolete committed revisions are eligible. Never remove authority from
   * the current manifest, uncommitted transactions, legacy backup or transcripts. */
  async retire(current: StateManifest): Promise<void> {
    const keep = new Set(current.refs.map(ref => `${ref.scope}/${ref.revision}.json`));
    const obsolete = [...this.known].filter(relative => !keep.has(relative));
    const scopes = new Set(current.refs.map(ref => ref.scope));
    await parallel(obsolete, async relative => {
      const scope = path.dirname(relative);
      if (!scopes.has(scope)) this.synced.delete(path.join(this.directory, scope));
      // An unlink failure can itself have an uncertain outcome. A later
      // return to this revision must re-establish existence and durability.
      this.known.delete(relative);
      await unlink(path.join(this.directory, relative)).catch(() => {});
    });
  }
}
