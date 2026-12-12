import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { missingRecordedResults, provenNestedEvidence, type RecoveryCall, type TranscriptCall } from "./tool-result-recovery.js";

/** Exact transcript-level plan for reusing already durable top-level results.
 * It is evidence only: it does NOT establish that resuming inference is safe
 * with respect to extension hooks (before_agent_start, input, agent_end ...),
 * which the caller must establish separately before continuing a run. */
export interface TranscriptRecoveryPlan {
  /** File-backed native session; external/in-memory transcripts are never bound. */
  file: string;
  /** Leaf observed while planning; application refuses a moved branch. */
  leafId: string;
  /** The trailing assistant tool-use message whose batch is completed. */
  assistantEntryId: string;
  /** Missing results, in assistant order, to append after the existing prefix. */
  append: RecoveredToolResult[];
}
export interface RecoveredToolResult {
  role: "toolResult"; toolCallId: string; toolName: string; content: unknown[];
  details?: unknown; usage?: unknown; isError: boolean; timestamp: number;
}

type MessageEntry = Extract<SessionEntry, { type: "message" }>;
const message = (entry: SessionEntry | undefined): Record<string, unknown> | undefined =>
  entry?.type === "message" ? (entry as MessageEntry).message as unknown as Record<string, unknown> : undefined;
const toolCalls = (msg: Record<string, unknown>): TranscriptCall[] =>
  Array.isArray(msg.content) ? msg.content.filter(part => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall")
    .map(part => ({ id: (part as { id: string }).id, name: (part as { name: string }).name, arguments: (part as { arguments: unknown }).arguments })) : [];
// JSON round trip: the ledger stores JSON-exact snapshots, the session file JSONL.
const json = (value: unknown): unknown => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
/** The model-visible projection of a result. usage/nestedCalls/timestamps are
 * session bookkeeping (nested usage is merged in by the SDK) and not compared. */
function sameVisibleResult(transcript: Record<string, unknown>, call: RecoveryCall): boolean {
  if (call.state !== "settled" || !call.result || typeof call.result.content !== "object" || call.result.content === null) return false;
  const recorded = call.result.content as { content?: unknown; details?: unknown };
  return transcript.toolCallId === call.id && transcript.toolName === call.name && transcript.isError === call.result.isError &&
    isDeepStrictEqual(json(transcript.content), json(recorded.content ?? [])) && isDeepStrictEqual(json(transcript.details), json(recorded.details));
}

export const RECOVERY_CONTINUATION_TYPE = "harness-recovery-continuation";
export const isRecoveryContinuation = (entry: SessionEntry | undefined): boolean =>
  entry?.type === "custom_message" && entry.customType === RECOVERY_CONTINUATION_TYPE;

/** PI discards aborted assistant messages before provider replay and does not
 * dispatch their partial tool calls. The planner still requires exact durable
 * coverage of every actually dispatched call and a complete preceding batch. */
export function isAbortedInference(entry: SessionEntry | undefined): boolean {
  const msg = message(entry);
  return msg?.role === "assistant" && msg.stopReason === "aborted" && Array.isArray(msg.content);
}

/** Plan the exact results to append, or undefined whenever binding cannot be proven.
 * Requirements (all fail closed):
 * - file-backed session; the branch ends in one assistant `toolUse` message followed
 *   by toolResult messages (an ordered, content-identical prefix of the batch).
 *   after a complete batch, trailing aborted inference and host continuation
 *   checkpoints are ignored for planning, not removed from the transcript;
 * - every batch call is uniquely recorded (ID, name, exact input) and settled with a
 *   durable, non-terminating result (see missingRecordedResults);
 * - every other ledger entry of the turn is either a settled call whose identical
 *   result already exists exactly once in this branch, or a settled nested call
 *   explicitly linked through settled evidence to one bound/batch parent.
 *   Pending/unknown calls always block: their effects are never replayed;
 * - each bound call ID occurs in exactly one assistant tool call in the branch, so a
 *   reused provider ID (e.g. "call_0") from another turn cannot be bound. */
export function planTranscriptRecovery(manager: Pick<SessionManager, "getSessionFile" | "getBranch" | "getLeafId">, evidence: readonly RecoveryCall[], now = Date.now()): TranscriptRecoveryPlan | undefined {
  const file = manager.getSessionFile();
  const leafId = manager.getLeafId();
  if (!file || !leafId || !evidence.length) return undefined;
  const branch = manager.getBranch();
  if (!branch.length || branch[branch.length - 1]!.id !== leafId) return undefined;
  let index = branch.length - 1;
  // Repeated shutdowns may leave a host continuation checkpoint after the
  // already-complete batch. Nothing below such a boundary may be reconstructed.
  while (index >= 0) {
    if (isRecoveryContinuation(branch[index])) {
      index--;
      if (message(branch[index])?.role === "system") index--;
    } else if (isAbortedInference(branch[index])) index--;
    else break;
  }
  const interruptedAfterBatch = index !== branch.length - 1;
  const trailing: Record<string, unknown>[] = [];
  while (index >= 0 && message(branch[index])?.role === "toolResult") trailing.unshift(message(branch[index--])!);
  const assistant = message(branch[index]);
  if (!assistant || assistant.role !== "assistant" || assistant.stopReason !== "toolUse") return undefined;
  const calls = toolCalls(assistant);
  if (!calls.length || trailing.length > calls.length ||
    (interruptedAfterBatch && trailing.length !== calls.length)) return undefined;
  const callCount = new Map<string, number>();
  const resultCount = new Map<string, number>();
  for (const entry of branch) {
    if (isAbortedInference(entry)) continue;
    const msg = message(entry);
    if (msg?.role === "assistant") for (const call of toolCalls(msg)) callCount.set(call.id, (callCount.get(call.id) ?? 0) + 1);
    if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") resultCount.set(msg.toolCallId, (resultCount.get(msg.toolCallId) ?? 0) + 1);
  }
  const batchIds = new Set(calls.map(call => call.id));
  // Earlier batches of the same turn: bind only exact, unique transcript results.
  const bound = new Set<string>();
  for (const item of evidence) {
    if (batchIds.has(item.id) || item.parentToolCallId !== undefined) continue;
    if (callCount.get(item.id) !== 1 || resultCount.get(item.id) !== 1) return undefined;
    const earlier = branch.slice(0, index).map(message).find(msg => msg?.role === "toolResult" && msg.toolCallId === item.id);
    if (!earlier || !sameVisibleResult(earlier, item)) return undefined;
    bound.add(item.id);
  }
  for (const id of batchIds) if (callCount.get(id) !== 1 || (resultCount.get(id) ?? 0) > 1) return undefined;
  if (!provenNestedEvidence(evidence, new Set([...batchIds, ...bound]))) return undefined;
  const remaining = evidence.filter(item => {
    let current = item;
    while (current.parentToolCallId) current = evidence.find(parent => parent.id === current.parentToolCallId)!;
    return !bound.has(current.id);
  });
  const results = missingRecordedResults(calls, remaining, []);
  if (!results) return undefined;
  for (let i = 0; i < trailing.length; i++) {
    const call = remaining.find(item => item.id === calls[i]!.id)!;
    if (!sameVisibleResult(trailing[i]!, call)) return undefined;
  }
  const append = results.slice(trailing.length).map(({ toolCallId, toolName, isError, result }): RecoveredToolResult => {
    const recorded = result as { content: unknown[]; details?: unknown; usage?: unknown };
    return { role: "toolResult", toolCallId, toolName, content: structuredClone(recorded.content),
      ...(recorded.details === undefined ? {} : { details: structuredClone(recorded.details) }),
      ...(recorded.usage === undefined ? {} : { usage: structuredClone(recorded.usage) }), isError, timestamp: now };
  });
  return { file, leafId, assistantEntryId: branch[index]!.id, append };
}

/** Append the planned results through the public SDK API, fsync the session file and
 * verify the reopened file is complete. Idempotent across crashes: a torn last line is
 * discarded by the SDK loader, a partial append is an exact prefix for a new plan.
 * This does not resume inference; it only makes the transcript match the ledger. */
export async function applyTranscriptRecovery(manager: SessionManager, plan: TranscriptRecoveryPlan, evidence: readonly RecoveryCall[]): Promise<void> {
  if (manager.getSessionFile() !== plan.file || manager.getLeafId() !== plan.leafId) throw Error("Transcript changed after recovery planning");
  for (const result of plan.append) manager.appendMessage(result as never);
  const handle = await open(plan.file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw Error("Recovered transcript is not a regular file");
    await handle.sync();
  } finally { await handle.close(); }
  const reopened = SessionManager.open(plan.file);
  const check = planTranscriptRecovery(reopened, evidence, 0);
  if (!check || check.append.length || check.assistantEntryId !== plan.assistantEntryId) throw Error("Recovered transcript could not be verified");
}
