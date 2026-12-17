import { createHash } from "node:crypto";
import { mkdir, open, lstat, readdir, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { syncDirStrict, writeFileDurableExclusive } from "./durable.js";
import type { TaskBook } from "./task-lifecycle.js";
import { mirror, same, UNCACHEABLE } from "./session-state-storage.js";

/** Immutable task-book pages are published before the ledger root. The root is
 * the only commit point; orphaned pages after a crash never become authority. */
export class TaskBookStorage {
  private readonly dir: string;
  private readonly known = new Map<string, string>();
  private readonly limit = 256 * 1024 * 1024;
  /** Pages of the last COMMITTED root (hydrated or acknowledged by committed()). */
  private committedPages?: Set<string>;
  /** Pages of each root this writer staged but has not seen committed yet. */
  private readonly staged = new Map<string, Set<string>>();
  /** Structural mirror per encoded item (by position and kind): an unchanged task/binding is
   * proven equal without JSON.stringify. A page whose items are all proven unchanged reuses its
   * hash; the file itself is still re-verified by put() exactly as before. */
  private items: Record<"tasks" | "bindings", Array<{ mirror: unknown; size: number } | undefined>> = { tasks: [], bindings: [] };
  private pagesByItems = new Map<string, string>();
  constructor(ledger: string) { this.dir = `${ledger}.task-book`; }
  private hash(raw: string): string { return createHash("sha256").update(raw).digest("hex"); }
  private authorizedGroup(gid: number): boolean {
    return typeof process.getgid === "function" &&
      [process.getgid(), ...(typeof process.getgroups === "function" ? process.getgroups() : [])].includes(gid);
  }
  private syncedDirectory?: string;
  private async validateDirectory() {
    const s = await lstat(this.dir, { bigint: true }), mode = Number(s.mode) & 0o7777;
    if (!s.isDirectory() || s.isSymbolicLink() ||
        typeof process.getuid === "function" && s.uid !== BigInt(process.getuid()) ||
        !([0o500, 0o700, 0o2500, 0o2700].includes(mode) || [0o750, 0o770, 0o2750, 0o2770].includes(mode) && this.authorizedGroup(Number(s.gid))))
      throw Error("Unsafe task book directory");
    return s;
  }
  private async directory(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const info = await this.validateDirectory();
    // Only the directory entry is stable, not its contents. A new inode,
    // uncertain sync or changed permissions must go through sealing again.
    const identity = [info.dev, info.ino, info.birthtimeNs].join(":");
    if (info.birthtimeNs > 0n && (info.mode & 0o7777n) === 0o700n && this.syncedDirectory === identity) return;
    this.syncedDirectory = undefined;
    const h = await open(this.dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (((await h.stat()).mode & 0o700) !== 0o700) throw Error("Task book directory is owner-read-only");
      await h.chmod(0o700); await h.sync();
    } finally { await h.close(); }
    await syncDirStrict(path.dirname(this.dir));
    this.syncedDirectory = identity;
  }
  private validateFile(s: import("node:fs").Stats | import("node:fs").BigIntStats): void {
    const mode = Number(s.mode) & 0o7777;
    if (!s.isFile() || s.size > this.limit ||
        !([0o400, 0o600].includes(mode) || [0o640, 0o660].includes(mode) && this.authorizedGroup(Number(s.gid))) ||
        typeof process.getuid === "function" && Number(s.uid) !== process.getuid()) throw Error("Unsafe task book page");
  }
  private fingerprint(s: import("node:fs").BigIntStats): string {
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid, s.gid, s.nlink].join(":");
  }
  private async identity(hash: string): Promise<string> {
    const s = await lstat(path.join(this.dir, `${hash}.json`), { bigint: true });
    this.validateFile(s);
    return this.fingerprint(s);
  }
  private async read(hash: string, durable = false): Promise<{ raw: string; identity?: string }> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid task book page reference");
    const h = await open(path.join(this.dir, `${hash}.json`), (durable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      this.validateFile(await h.stat());
      // Seal before taking the descriptor identity: chmod may itself change ctime.
      // The verified bytes, fsync and receipt must all refer to this SAME file.
      if (durable) await h.chmod(0o600);
      const before = durable ? this.fingerprint(await h.stat({ bigint: true })) : undefined;
      const raw = await h.readFile("utf8");
      if (this.hash(raw) !== hash) throw Error("Task book page checksum mismatch");
      if (!durable) return { raw };
      await h.sync(); await syncDirStrict(this.dir);
      const after = await h.stat({ bigint: true }); this.validateFile(after);
      const identity = this.fingerprint(after);
      if (identity !== before) throw Error("Task book page changed during verification");
      return { raw, identity };
    } finally { await h.close(); }
  }
  private async put(value: unknown, provenHash?: string): Promise<string> {
    // A structurally proven unchanged page of this writer: skip encoding, but keep the
    // per-stage ownership/mode/identity check of its already durable file.
    if (provenHash !== undefined) {
      const known = this.known.get(provenHash);
      if (known !== undefined && await this.identity(provenHash).catch(() => undefined) === known) return provenHash;
    }
    const raw = JSON.stringify(value), hash = this.hash(raw);
    if (Buffer.byteLength(raw) > this.limit) throw Error("Task book page exceeds reader budget");
    const known = this.known.get(hash);
    if (known !== undefined) {
      // Reuse only this writer's fully durable immutable file, not a hydration
      // receipt. Check ownership/mode and nanosecond identity on EVERY stage.
      // Missing pages still fail closed; changed files cross the original
      // checksum + chmod + file/directory fsync barrier before cache refresh.
      if (await this.identity(hash) === known) return hash;
    } else {
      try { await writeFileDurableExclusive(path.join(this.dir, `${hash}.json`), raw, undefined, syncDirStrict); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    // Also verify new pages: a later pathname lstat is never a receipt for the
    // inode actually written/read/fsynced. Cache ONLY the verified descriptor's
    // identity after confirming that the published pathname still names it.
    const verified = await this.read(hash, true);
    if (verified.raw !== raw || verified.identity === undefined || await this.identity(hash) !== verified.identity)
      throw Error("Task book page changed before cache refresh");
    this.known.set(hash, verified.identity); return hash;
  }
  async stage(book: TaskBook): Promise<{ version: 1; root: string }> {
    await this.directory();
    const tasks: string[] = [], bindings: string[] = [];
    // Stable item-count pages plus a byte budget: a single permitted large task
    // gets its own page, while ordinary small updates only rewrite one page.
    const pages = async (kind: "tasks" | "bindings", items: unknown[], max: number, out: string[]) => {
      const cache = this.items[kind], next: typeof cache = [], used = new Map<string, string>();
      let page: unknown[] = [], bytes = 0, start = 0, unchanged = true;
      const flush = async (end: number) => {
        // Same page boundaries and every item proven unchanged: identical bytes, so identical hash.
        const id = `${kind}:${start}:${end}`, known = unchanged ? this.pagesByItems.get(id) : undefined;
        const hash = await this.put({ kind, items: page }, known);
        used.set(id, hash); out.push(hash);
      };
      for (let i = 0; i < items.length; i++) {
        const item = items[i], cached = cache[i];
        let size: number, proven = false;
        if (cached && same(cached.mirror, item)) { size = cached.size; proven = true; next[i] = cached; }
        else {
          size = Buffer.byteLength(JSON.stringify(item)) + 1;
          try { next[i] = { mirror: mirror(item), size }; } catch (error) { if (error !== UNCACHEABLE) throw error; next[i] = undefined; }
        }
        if (page.length && (page.length >= max || bytes + size > 4 * 1024 * 1024)) {
          await flush(i); page = []; bytes = 0; start = i; unchanged = true;
        }
        page.push(item); bytes += size; unchanged &&= proven;
      }
      if (page.length) await flush(items.length);
      this.items[kind] = next;
      for (const key of [...this.pagesByItems.keys()]) if (key.startsWith(`${kind}:`)) this.pagesByItems.delete(key);
      for (const [key, hash] of used) this.pagesByItems.set(key, hash);
    };
    await pages("tasks", book.tasks, 64, tasks);
    await pages("bindings", book.bindings, 256, bindings);
    const root = await this.put({ version: 1, tasks, bindings, ...(book.sourceSeq ? { sourceSeq: book.sourceSeq } : {}) });
    await syncDirStrict(this.dir);
    this.staged.clear(); this.staged.set(root, new Set([root, ...tasks, ...bindings]));
    return { version: 1, root };
  }
  /** Cheap re-publication check for an unchanged, already committed root: every page
   * still has the exact verified identity this writer cached. False means: stage again
   * (which repairs or refuses). Never trusts a hydration receipt. */
  async verifyCommitted(ref: { version: 1; root: string }): Promise<boolean> {
    const pages = this.committedPages;
    if (!pages?.has(ref.root)) return false;
    try {
      await this.validateDirectory();
      const checks = await Promise.all([...pages].map(async hash => {
        const known = this.known.get(hash);
        return known !== undefined && await this.identity(hash) === known;
      }));
      return checks.every(Boolean);
    } catch { return false; }
  }
  /** The ledger root now durably names `ref`. Pages only the previous committed root
   * used are unreachable from every committed generation and are removed. Call ONLY
   * after a successful (non-uncertain) ledger publication by the single home owner. */
  async committed(ref: { version: 1; root: string }): Promise<number> {
    const next = this.staged.get(ref.root); this.staged.clear();
    if (!next) return 0;
    const previous = this.committedPages; this.committedPages = next;
    if (!previous) return 0;
    let removed = 0;
    for (const hash of previous) {
      if (next.has(hash)) continue;
      try { await unlink(path.join(this.dir, `${hash}.json`)); removed++; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.known.delete(hash);
    }
    if (removed) await syncDirStrict(this.dir);
    return removed;
  }
  /** Offline maintenance only: caller must hold exclusive ownership across all
   * readers and writers, e.g. with the existing process-wide home lock. */
  async collectOffline(ref: { version: 1; root: string }): Promise<number> {
    const manifest = JSON.parse((await this.read(ref.root)).raw);
    if (manifest.version !== 1 || !Array.isArray(manifest.tasks) || !Array.isArray(manifest.bindings)) throw Error("Invalid task book manifest");
    const keep = new Set<string>([ref.root, ...manifest.tasks, ...manifest.bindings]); let removed = 0;
    this.committedPages = keep;
    for (const name of await readdir(this.dir)) {
      const match = /^([a-f0-9]{64})\.json$/.exec(name);
      if (!match || keep.has(match[1])) continue;
      try { await unlink(path.join(this.dir, name)); removed++; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.known.delete(match[1]);
    }
    await syncDirStrict(this.dir); return removed;
  }
  async hydrate(ref: unknown): Promise<TaskBook> {
    try { return await this.hydratePages(ref); }
    catch (cause) { throw new Error("Cannot load retained task book pages", { cause }); }
  }
  private async hydratePages(ref: unknown): Promise<TaskBook> {
    const r = ref as { version?: unknown; root?: unknown };
    if (!r || r.version !== 1 || typeof r.root !== "string" || Object.keys(r).some(k => k !== "version" && k !== "root")) throw Error("Invalid task book root");
    await this.validateDirectory();
    const root = JSON.parse((await this.read(r.root)).raw);
    if (root.version !== 1 || !Array.isArray(root.tasks) || !Array.isArray(root.bindings)) throw Error("Invalid task book manifest");
    if (root.sourceSeq !== undefined && (!Number.isSafeInteger(root.sourceSeq) || root.sourceSeq < 1)) throw Error("Invalid task book manifest");
    const book: TaskBook = { tasks: [], bindings: [], ...(root.sourceSeq ? { sourceSeq: root.sourceSeq } : {}) };
    this.committedPages = new Set<string>([r.root, ...root.tasks, ...root.bindings]);
    for (const kind of ["tasks", "bindings"] as const) for (const hash of root[kind]) {
      const page = JSON.parse((await this.read(hash)).raw);
      if (page.kind !== kind || !Array.isArray(page.items) || page.items.length > (kind === "tasks" ? 64 : 256)) throw Error("Invalid task book page");
      if (kind === "tasks") book.tasks.push(...page.items); else book.bindings.push(...page.items);
    }
    return book;
  }
}
