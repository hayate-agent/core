import { isDeepStrictEqual } from "node:util";

/** Snapshot SDK results using JSON's treatment of nested undefined: omitted in
 * objects, null in arrays. Reject other lossy or effectful values rather than
 * recording misleading recovery evidence. */
export function snapshotToolResult(value: unknown): unknown {
  const visiting = new Set<object>();
  const validate = (v: unknown, nested: boolean): void => {
    if (v === undefined && nested) return;
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)) return;
    if (typeof v !== "object" || v === null || visiting.has(v)) throw Error("Non-serializable tool result");
    const array = Array.isArray(v);
    if (array ? Object.getPrototypeOf(v) !== Array.prototype : Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) throw Error("Non-serializable tool result");
    const keys = Reflect.ownKeys(v);
    if (array && keys.length !== v.length + 1) throw Error("Non-serializable tool result");
    visiting.add(v);
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= v.length))) throw Error("Non-serializable tool result");
      const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
      if (!descriptor.enumerable || !("value" in descriptor)) throw Error("Non-serializable tool result");
      validate(descriptor.value, true);
    }
    visiting.delete(v);
  };
  validate(value, false);
  return JSON.parse(JSON.stringify(value));
}

/** Evidence only: callers must separately establish turn/session ownership and safe
 * hook boundaries before changing a transcript or continuing a run. */
export interface RecoveryCall {
  id: string;
  name: string;
  state: "pending" | "settled" | "unknown";
  input?: unknown;
  parentToolCallId?: string;
  result?: { content: unknown; isError: boolean };
}
export interface TranscriptCall { id: string; name: string; arguments: unknown }
export interface TranscriptResult { toolCallId: string; toolName: string; isError: boolean; result: unknown }

/** Every omitted nested effect needs explicit, acyclic linkage through settled
 * evidence to a bound top-level call. An ID prefix alone proves nothing. */
export function provenNestedEvidence(evidence: readonly RecoveryCall[], roots: ReadonlySet<string>): boolean {
  const byId = new Map<string, RecoveryCall>();
  for (const item of evidence) {
    if (!item.id || byId.has(item.id) || item.state !== "settled") return false;
    byId.set(item.id, item);
  }
  for (const root of roots) if (!byId.has(root) || byId.get(root)!.parentToolCallId !== undefined) return false;
  for (const item of evidence) {
    const seen = new Set<string>();
    let current = item;
    while (!roots.has(current.id)) {
      if (seen.has(current.id) || !current.parentToolCallId) return false;
      seen.add(current.id);
      const parent = byId.get(current.parentToolCallId);
      if (!parent) return false;
      current = parent;
    }
  }
  return true;
}

/** Select missing results only for an exact, complete batch. Never infer that an
 * absent or uncertain action is safe to repeat. The existing results must be an
 * ordered prefix; ambiguity and unaccounted observations fail closed. */
export function missingRecordedResults(calls: readonly TranscriptCall[], evidence: readonly RecoveryCall[], existing: readonly TranscriptResult[]): TranscriptResult[] | undefined {
  if (!calls.length || existing.length > calls.length) return undefined;
  const ids = new Set<string>();
  if (!provenNestedEvidence(evidence, new Set(calls.map(call => call.id)))) return undefined;
  const results: TranscriptResult[] = [];
  for (const call of calls) {
    if (!call.id || !call.name || ids.has(call.id)) return undefined;
    ids.add(call.id);
    const candidates = evidence.filter(item => item.id === call.id);
    if (candidates.length !== 1) return undefined;
    const item = candidates[0]!;
    if (item.name !== call.name || item.state !== "settled" || !Object.hasOwn(item, "input") || !isDeepStrictEqual(item.input, call.arguments) || !item.result || typeof item.result.isError !== "boolean" || !Object.hasOwn(item.result, "content")) return undefined;
    // A terminating result deliberately ends the SDK run. Resuming inference
    // after it would change execution semantics, even if the result is durable.
    const result = item.result.content;
    if (!result || typeof result !== "object" || Array.isArray(result) || !Array.isArray((result as { content?: unknown }).content) || (result as { terminate?: unknown }).terminate !== undefined && (result as { terminate?: unknown }).terminate !== false) return undefined;
    results.push({ toolCallId: call.id, toolName: call.name, isError: item.result.isError, result });
  }
  // An ID cannot simultaneously identify a top-level call and a nested call
  // of another top-level call, even when both have settled results.
  for (const call of calls) if (calls.some(other => other !== call && call.id.startsWith(`${other.id}/`))) return undefined;
  for (let i = 0; i < existing.length; i++) if (!isDeepStrictEqual(existing[i], results[i])) return undefined;
  return results.slice(existing.length);
}
