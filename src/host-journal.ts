import { createHash, randomUUID } from "node:crypto";
import { syncDirStrict, writeFileDurable, writeFileDurableExclusive } from "./durable.js";
import { ConnectorLedgerStorage, LedgerEncoder, type LedgerSnapshot } from "./ledger-storage.js";
import { readRegular } from "./session-state-storage.js";
import { StateStore, type PersistedState } from "./state.js";
import type { TaskBook } from "./task-lifecycle.js";

// v4 belongs to the main host only. Old hosts must reject it, never silently
// use a stale inbox. The review ledger keeps its independent storage protocol.
const stateRows = { sessions: 1, pending: 1, outbox: 1, subagents: 1, seen: 128 };
const bookRows = { tasks: 1, bindings: 1 };
const workerRows = { executions: 1, events: 1, waitAuthorityDenials: 1, receipts: 1 };
export const journalRows = { ...workerRows, turns: 1, ...bookRows, ...stateRows };
const hash = (raw?: string) => raw === undefined ? "absent" : createHash("sha256").update(raw).digest("hex");
const pointer = (id: string) => JSON.stringify({ version: 3, journal: id }) + "\n";

type Section = { snapshot: LedgerSnapshot; bytes: number };
function encode(encoder: LedgerEncoder, value: Record<string, unknown>): Section {
  const snapshot = encoder.encode(value);
  return { snapshot, bytes: encoder.encodedBytes };
}
function equal(a: LedgerSnapshot, b: LedgerSnapshot): boolean {
  return JSON.stringify(a.header) === JSON.stringify(b.header) && a.collections.length === b.collections.length &&
    a.collections.every(({ name, rows }, i) => {
      const other = b.collections[i]!;
      return name === other.name && rows.length === other.rows.length && rows.every((r, j) => r.hash === other.rows[j]!.hash);
    });
}
function validateState(state: PersistedState): void {
  if (state.version !== 1 || !Array.isArray(state.sessions) || typeof state.paused !== "boolean" ||
      !["queue", "steer", "interrupt"].includes(state.busyMode) ||
      new Set(state.sessions.map(session => session.key)).size !== state.sessions.length ||
      [...state.sessions.map(s => s.key), ...(state.pending ?? []).map(i => i.sessionKey),
        ...(state.outbox ?? []).map(e => e.sessionKey), ...(state.subagents ?? []).map(s => s.parent)]
        .some(key => typeof key !== "string" || !key)) throw Error("Invalid journal host state");
}

/** Used exclusively inside ExecutionStore's writer queue. A section is immutable
 * encoded bytes, never a reference into a live session. Advance caches of the
 * committed generation only after the backend has confirmed the transaction. */
export class HostJournal {
  private readonly states = new LedgerEncoder(stateRows);
  private readonly workers = new LedgerEncoder(workerRows);
  private readonly books = new LedgerEncoder(bookRows);
  private readonly turns = new LedgerEncoder({ turns: 1 });
  private host?: Section;
  private ledger?: Section;
  private book?: Section;
  private turnRows?: Section;
  private id: string = randomUUID();
  private source = "absent";
  private legacy?: string;
  private published = false;
  private uncertain = false;
  private restored?: PersistedState;
  activeBytes = 0;
  constructor(private readonly file: string, private readonly storage: ConnectorLedgerStorage) {}

  /** A crash between database commit and state pointer replacement is recoverable
   * only against the exact prior state manifest. Neither missing nor foreign
   * authority may be treated as a fresh home. */
  async open(document?: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const raw = await readRegular(this.file).catch(error => { if (error.code !== "ENOENT") throw error; return undefined; });
    if (document?.version !== 4) {
      this.source = hash(raw);
      this.legacy = raw;
      this.restored = await new StateStore(this.file).load();
      if (this.restored) this.host = this.prepare(this.restored);
      return document;
    }
    const { journal, source, host, sessions, pending, outbox, subagents, seen, tasks, bindings, sourceSeq, ...ledger } = document;
    if (typeof journal !== "string" || !journal || typeof source !== "string" ||
        !/^(?:sealed|absent|[a-f0-9]{64})$/.test(source) || (raw !== pointer(journal) && hash(raw) !== source) ||
        ledger.taskBook !== undefined || ledger.taskBookRef !== undefined || !Array.isArray(ledger.executions) ||
        ledger.executions.some(row => !row || Object.hasOwn(row, "dependencyRef"))) throw Error("Invalid host journal authority");
    this.id = journal;
    this.source = source;
    this.published = raw === pointer(journal);
    if (!this.published) this.legacy = raw;
    if (host !== null) {
      if (!host || typeof host !== "object" || Array.isArray(host)) throw Error("Invalid journal host header");
      const state = { ...host, sessions, pending, outbox, subagents, seen } as PersistedState;
      for (const key of ["pending", "outbox", "subagents", "seen"] as const) if (state[key] === undefined) delete state[key];
      this.host = this.prepare(state);
      this.restored = state;
    } else if ([sessions, pending, outbox, subagents, seen].some(value => value !== undefined)) throw Error("Orphan journal host rows");
    if (tasks !== undefined || bindings !== undefined || sourceSeq !== undefined) {
      if (!Array.isArray(tasks) || !Array.isArray(bindings) || (sourceSeq !== undefined &&
          (!Number.isSafeInteger(sourceSeq) || Number(sourceSeq) < 1))) throw Error("Invalid journal task book");
      ledger.taskBook = { tasks, bindings, ...(sourceSeq === undefined ? {} : { sourceSeq }) };
    }
    return { ...ledger, version: 1 };
  }

  takeState(): PersistedState | undefined {
    const state = this.restored;
    this.restored = undefined;
    return state;
  }
  private prepare(state: PersistedState): Section {
    validateState(state);
    return encode(this.states, { ...state });
  }
  assertWritable(): void {
    this.storage.assertWritable();
    if (this.uncertain) throw Error("Uncertain journal publication; restart required");
  }

  async commit(data: { taskBook?: TaskBook; turns?: unknown[]; executions: unknown[]; events: unknown[] },
    change: "all" | "turn" | "state", state?: PersistedState): Promise<void> {
    this.assertWritable();
    const host = state ? this.prepare(state) : this.host;
    if (change === "state" && this.published && this.ledger && host && this.host && equal(this.host.snapshot, host.snapshot)) return;
    const { taskBook, turns, ...rest } = data;
    const refresh = change === "all" || !this.ledger;
    const ledger = refresh ? encode(this.workers, rest) : this.ledger!;
    const book = refresh ? encode(this.books, { tasks: taskBook?.tasks, bindings: taskBook?.bindings }) : this.book!;
    const turnRows = change === "state" && this.turnRows ? this.turnRows : encode(this.turns, { turns });
    const snapshot = {
      header: { ...ledger.snapshot.header, version: 4, journal: this.id, source: this.published ? "sealed" : this.source,
        host: host?.snapshot.header ?? null, sourceSeq: taskBook?.sourceSeq },
      collections: [ledger, turnRows, book, host].flatMap(section => section?.snapshot.collections ?? []),
    };
    if (!this.published) {
      await this.storage.preserveLegacy();
      if (this.legacy !== undefined) {
        const backup = `${this.file}.pre-journal`;
        try { await writeFileDurableExclusive(backup, this.legacy, undefined, syncDirStrict); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await readRegular(backup, true, true) !== this.legacy) throw error;
        }
      }
    }
    await this.storage.publish(snapshot);
    if (!this.published) {
      try { await writeFileDurable(this.file, pointer(this.id), 0o600, undefined, syncDirStrict); }
      catch (error) { this.uncertain = true; throw error; }
      this.published = true;
      this.legacy = undefined;
    }
    this.ledger = ledger;
    this.book = book;
    this.turnRows = turnRows;
    this.host = host;
    this.activeBytes = ledger.bytes + turnRows.bytes;
  }
}
