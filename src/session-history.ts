import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import type { SessionProvider } from "./sessions.js";
import { historyDirectoryKey, matchesHistoryOperator, type HistoryOperator } from "./history-ownership.js";

export interface HistorySession { session_id: string; title: string; updated_at: string; source_revision: string }
export interface HistoryEvent {
  session_id: string; event_id: string; parent_id: string | null; seq: number;
  timestamp: string; role: string; text: string; truncated: boolean;
}
export interface HistoryToolCall { session_id: string; event_id: string; call_id: string; tool_name: string; arguments: string }
export interface HistoryToolResult { session_id: string; event_id: string; call_id: string; tool_name: string; is_error: number | null; text: string }
export interface HistorySnapshot {
  version: 1; scope: "conversation" | "local-workspace" | "agent-operator"; sessions: HistorySession[];
  events: HistoryEvent[]; tool_calls: HistoryToolCall[]; tool_results: HistoryToolResult[];
  coverage: { complete: boolean; reasons: string[]; sessionOffset: number; nextSessionOffset?: number; indexedAt: string };
}
export interface HistoryRequest { sessionOffset?: number; sessionLimit?: number }
export interface SessionHistorySource { snapshot(key: string, request?: HistoryRequest, signal?: AbortSignal): Promise<HistorySnapshot> }
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const safeKey = (key: string) => key.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "default";
const MAX_FILE = 8 * 1024 * 1024, MAX_INPUT = 16 * 1024 * 1024, MAX_EVENTS = 5000;

/** Read-only host adapter. No global PI discovery, paths or model-selected scopes.
 * Local catalog identity grants workspace history; cwd alone never grants access.
 * Each request is a bounded fresh snapshot, not an eventually consistent cache.
 */
export class LocalSessionHistory implements SessionHistorySource {
  constructor(private readonly home: string, private readonly provider: () => SessionProvider | undefined = () => undefined,
    private readonly operator?: HistoryOperator) {}

  private async names(parts: string[], pattern: RegExp, limit: number, reasons: Set<string>, directories = false): Promise<string[]> {
    const dir = path.join(this.home, ...parts);
    try {
      const root = await realpath(this.home);
      if (await realpath(dir) !== path.join(root, ...parts)) throw Error("Unsafe history directory");
      const handle = await opendir(dir), names: string[] = [];
      try {
        let inspected = 0;
        for await (const entry of handle) {
          if (++inspected > 10000) { reasons.add("directory_scan_limit"); break; }
          if (!pattern.test(entry.name)) continue;
          if (!(directories ? entry.isDirectory() : entry.isFile()) || entry.isSymbolicLink()) { reasons.add("unsafe_source"); continue; }
          names.push(entry.name);
          if (names.length > limit) {
            reasons.add("source_catalog_limit");
            names.sort();
            // Keep the newest native filenames within the bounded scan, rather
            // than whichever filesystem iteration happened to return first.
            if (parts[0] === "sessions") names.shift(); else names.pop();
          }
        }
      } finally { /* async directory iterator closes its handle, including on break */ }
      return names.sort().slice(0, limit);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      reasons.add("source_directory_unavailable"); return [];
    }
  }
  private async read(parts: string[], max: number): Promise<string> {
    const file = path.join(this.home, ...parts), root = await realpath(this.home);
    if (await realpath(path.dirname(file)) !== path.join(root, ...parts.slice(0, -1))) throw Error("Unsafe history path");
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > max) throw Error("History source exceeds bounds");
      const buffer = Buffer.alloc(Math.min(max + 1, before.size + 1));
      let bytesRead = 0;
      while (bytesRead < before.size) {
        const part = await handle.read(buffer, bytesRead, before.size - bytesRead, bytesRead);
        if (!part.bytesRead) break;
        bytesRead += part.bytesRead;
      }
      if (bytesRead !== before.size) throw Error("Incomplete history source read");
      const after = await handle.stat();
      if (bytesRead > max || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw Error("History source changed during read");
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally { await handle.close(); }
  }
  async snapshot(key: string, request: HistoryRequest = {}, signal?: AbortSignal): Promise<HistorySnapshot> {
    const offset = request.sessionOffset ?? 0, limit = request.sessionLimit ?? 10;
    if (!key || key.length > 1000 || !Number.isInteger(offset) || offset < 0 || offset > 10000 || !Number.isInteger(limit) || limit < 1 || limit > 20) throw Error("Invalid history bounds");
    signal?.throwIfAborted();
    const reasons = new Set<string>();
    let keys = [key], scope: HistorySnapshot["scope"] = "conversation";
    // Only host-generated local conversation slots have this exact form. Validate
    // against authoritative private catalog metadata, not transcript cwd claims.
    const local = /^(local-[a-f0-9]{24}-)([a-f0-9-]{36})$/.exec(key);
    if (local && !this.operator) {
      const names = await this.names(["local-sessions"], /^local-[a-f0-9]{24}-[a-f0-9-]{36}\.json$/, 1000, reasons);
      const rows: Array<{ key: string; workspace: string; id: string }> = [];
      for (const name of names.filter(n => n.startsWith(local[1]!))) {
        signal?.throwIfAborted();
        try {
          const row = JSON.parse(await this.read(["local-sessions", name], 16384));
          if (row.key === name.slice(0, -5) && row.key === local[1] + row.id && typeof row.workspace === "string" && path.isAbsolute(row.workspace) &&
              `local-${hash(row.workspace).slice(0, 24)}-` === local[1]) rows.push(row);
          else reasons.add("invalid_local_catalog");
        } catch { reasons.add("invalid_local_catalog"); }
      }
      const owner = rows.find(row => row.key === key);
      if (owner) { keys = rows.filter(row => row.workspace === owner.workspace).map(row => row.key); scope = "local-workspace"; }
      else reasons.add("local_catalog_unavailable");
    }
    const provider = this.provider();
    if (this.operator && !provider) {
      // Identity is installation-supplied, not chosen by the model. Only explicit
      // per-directory provenance grants own-agent cross-conversation access.
      keys = []; scope = "agent-operator";
      try {
        const currentDirectory = historyDirectoryKey(key);
        const current = JSON.parse(await this.read(["sessions", currentDirectory, ".hayate-history-operator.json"], 4096));
        if (!matchesHistoryOperator(current, this.operator, currentDirectory)) throw Error("Current operator not proven");
        const directories = await this.names(["sessions"], /^[a-zA-Z0-9._-]{1,120}$/, 1000, reasons, true);
        for (const directory of directories) {
          signal?.throwIfAborted();
          try {
            const identity = JSON.parse(await this.read(["sessions", directory, ".hayate-history-operator.json"], 4096));
            if (matchesHistoryOperator(identity, this.operator, directory)) keys.push(directory);
            else reasons.add("other_operator_excluded");
          } catch { reasons.add("operator_identity_unproven"); }
        }
      } catch { reasons.add("operator_identity_unproven"); }
    } else if (this.operator && provider) {
      // A provider with only conversation list/load cannot attest operator scope.
      // Do not quietly fall back to a potentially foreign conversation here.
      keys = []; scope = "agent-operator"; reasons.add("provider_operator_catalog_unavailable");
    }
    const snapshot: HistorySnapshot = { version: 1, scope, sessions: [], events: [], tool_calls: [], tool_results: [],
      coverage: { complete: false, reasons: [], sessionOffset: offset, indexedAt: new Date().toISOString() } };
    let inputBytes = 0;
    const candidates: Array<{ key: string; name?: string; id?: string }> = [];
    const claimedNativeKeys = new Map<string, string>();
    // Unlike native JSONL, provider internals must never be guessed from files.
    const conversationLimit = scope === "agent-operator" ? 1000 : 100;
    if (keys.length > conversationLimit) reasons.add("conversation_catalog_limit");
    for (const conversation of keys.slice(0, conversationLimit)) {
      signal?.throwIfAborted();
      if (provider) {
        try {
          const rows = await provider.list(conversation, 0, 100);
          if (rows.length === 100) reasons.add("provider_catalog_limit");
          for (const row of rows) if (row.key === conversation) candidates.push({ key: conversation, id: row.id });
        } catch { reasons.add("provider_unavailable"); }
      } else {
        // safeKey is legacy lossy encoding. Restrict ambiguous keys instead of
        // allowing collisions/traversal to expose another conversation's files.
        if (scope !== "agent-operator" && !(scope === "local-workspace" && /^local-[a-f0-9]{24}-[a-f0-9-]{36}$/.test(conversation))) {
          try {
            const owner = JSON.parse(await this.read(["sessions", safeKey(conversation), ".hayate-history-owner.json"], 4096));
            if (owner.version !== 1 || owner.key !== conversation) throw Error("Wrong history owner");
          } catch { reasons.add("native_owner_not_proven"); continue; }
        }
        const directoryKey = safeKey(conversation);
        // A persisted operator boundary also constrains compatibility readers:
        // removing startup policy must never restore conversation-only access.
        try {
          const identity = JSON.parse(await this.read(["sessions", directoryKey, ".hayate-history-operator.json"], 4096));
          if (!this.operator || !matchesHistoryOperator(identity, this.operator, directoryKey)) throw Error("Operator changed");
        } catch (error) {
          if (scope === "agent-operator" || (error as NodeJS.ErrnoException).code !== "ENOENT") {
            reasons.add("operator_identity_unproven"); continue;
          }
        }
        if (directoryKey === "." || directoryKey === "..") { reasons.add("unsafe_conversation_key"); continue; }
        if (claimedNativeKeys.has(directoryKey) && claimedNativeKeys.get(directoryKey) !== conversation) { reasons.add("ambiguous_native_conversation_key"); continue; }
        claimedNativeKeys.set(directoryKey, conversation);
        const names = await this.names(["sessions", safeKey(conversation)], /^[^/]+\.jsonl$/, 1000, reasons);
        for (const name of names.reverse()) candidates.push({ key: conversation, name });
      }
      if (candidates.length > 2000) { reasons.add("source_catalog_limit"); break; }
    }
    if (offset > 0) reasons.add("session_window");
    if (candidates.length > offset + limit) { snapshot.coverage.nextSessionOffset = offset + limit; reasons.add("session_window"); }
    for (const candidate of candidates.slice(offset, offset + limit)) {
      signal?.throwIfAborted();
      try {
        let entries: any[], raw: string, title = "", id: string, updated = "";
        if (provider) {
          const record = await provider.load(candidate.id!);
          if (record.key !== candidate.key || record.format !== "pi-session-v1") throw Error("Unsupported provider history");
          raw = JSON.stringify(record.entries);
          if (Buffer.byteLength(raw) > MAX_FILE) throw Error("Provider record too large");
          entries = record.entries; id = record.id; title = record.title; updated = record.updated;
        } else {
          raw = await this.read(["sessions", safeKey(candidate.key), candidate.name!], Math.min(MAX_FILE, MAX_INPUT - inputBytes));
          const lines = raw.split("\n");
          if (lines.at(-1) !== "") { lines.pop(); reasons.add("pending_jsonl_tail"); }
          entries = lines.filter(Boolean).map(line => JSON.parse(line));
          if (entries[0]?.type !== "session" || typeof entries[0]?.id !== "string") throw Error("Invalid native header");
          id = entries[0].id; updated = entries.at(-1)?.timestamp ?? entries[0].timestamp ?? "";
        }
        inputBytes += Buffer.byteLength(raw);
        if (inputBytes > MAX_INPUT || snapshot.events.length >= MAX_EVENTS) { reasons.add("snapshot_budget"); break; }
        const sid = hash(candidate.key + "\0" + id).slice(0, 40);
        if (entries.length > 20000) throw Error("Too many source entries");
        const byId = new Map<string, any>();
        for (const entry of entries) if (typeof entry?.id === "string" && entry.type !== "session") {
          if (byId.has(entry.id)) throw Error("Duplicate event id");
          byId.set(entry.id, entry);
        }
        const branch: any[] = [], seen = new Set<string>();
        let entry = [...byId.values()].at(-1);
        while (entry) {
          if (seen.has(entry.id)) throw Error("Cyclic branch");
          seen.add(entry.id); branch.push(entry);
          if (!entry.parentId) break;
          entry = byId.get(entry.parentId);
          if (!entry) reasons.add("missing_branch_parent");
        }
        branch.reverse();
        const stagedEvents: HistoryEvent[] = [], stagedCalls: HistoryToolCall[] = [], stagedResults: HistoryToolResult[] = [];
        for (const [seq, e] of branch.entries()) {
          const msg = e.message;
          if (!msg || !["user", "assistant", "toolResult", "bashExecution"].includes(msg.role)) continue;
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          let text = typeof msg.content === "string" ? msg.content : blocks.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n");
          // Do not recursively index retrieved transcript copies or private thinking.
          if (msg.role === "toolResult" && msg.toolName === "plugin_session_query") text = "[Session query result omitted; retrieve original sources]";
          const truncated = text.length > 2000;
          if (truncated) reasons.add("excerpt_only");
          stagedEvents.push({ session_id: sid, event_id: e.id, parent_id: e.parentId ?? null, seq,
            timestamp: typeof e.timestamp === "string" ? e.timestamp : "", role: msg.role, text: text.slice(0, 2000), truncated });
          if (!title && msg.role === "user") title = text.slice(0, 160);
          for (const b of blocks) if (b?.type === "toolCall" && typeof b.id === "string" && typeof b.name === "string") {
            const argumentsText = JSON.stringify(b.arguments ?? {});
            if (argumentsText.length > 2000) reasons.add("excerpt_only");
            stagedCalls.push({ session_id: sid, event_id: e.id, call_id: b.id, tool_name: b.name, arguments: argumentsText.slice(0, 2000) });
          }
          if (msg.role === "toolResult" && typeof msg.toolCallId === "string") stagedResults.push({ session_id: sid, event_id: e.id, call_id: msg.toolCallId,
            tool_name: String(msg.toolName ?? ""), is_error: typeof msg.isError === "boolean" ? Number(msg.isError) : null, text: text.slice(0, 2000) });
        }
        if (stagedCalls.length > 10000 || stagedResults.length > 10000) throw Error("Too many tool events");
        if (snapshot.events.length + stagedEvents.length > MAX_EVENTS) { reasons.add("snapshot_budget"); continue; }
        snapshot.sessions.push({ session_id: sid, title, updated_at: updated, source_revision: hash(raw) });
        snapshot.events.push(...stagedEvents); snapshot.tool_calls.push(...stagedCalls); snapshot.tool_results.push(...stagedResults);
      } catch { reasons.add("source_unavailable_or_oversized"); }
    }
    // Handovers/alternative branches/large artifacts are not represented as full
    // original events in this first adapter, and must never imply full coverage.
    reasons.add("selected_branches_only"); reasons.add("archives_and_artifacts_not_indexed");
    if (JSON.stringify(snapshot).length > MAX_INPUT) throw Error("Normalized history snapshot exceeds budget");
    snapshot.coverage.reasons = [...reasons];
    snapshot.coverage.complete = false;
    return snapshot;
  }
}
