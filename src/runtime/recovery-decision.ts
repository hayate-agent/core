import path from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { DurableTurn } from "../execution.js";
import type { RecoveryCall } from "./tool-result-recovery.js";
import { planTranscriptRecovery, type TranscriptRecoveryPlan } from "./transcript-result-recovery.js";

/** Why a restored turn's durable results were NOT attached. Every hold leaves the
 * transcript and the ledger untouched; no tool is ever executed again. */
export type RecoveryHoldReason =
  | "turn-missing" | "turn-owner-mismatch" | "turn-not-running" | "turn-stopped" | "turn-taken-over"
  | "run-rejected" | "pre-effect" | "no-tool-evidence"
  | "session-unbound" | "session-mismatch"
  | "hook-boundary-unproven" | "batch-unproven";

export type RecoveryDecision =
  | { action: "attach"; plan: TranscriptRecoveryPlan; evidence: RecoveryCall[] }
  | { action: "hold"; reason: RecoveryHoldReason };

/** Facts the caller must supply; nothing here is inferred or defaulted to "safe". */
export interface RecoveryOwnership {
  /** Identity of the restored input that owns the durable turn. */
  turnId: string;
  sessionKey: string;
  /** Native session file the durable turn actually ran in, as recorded by its
   * owner before the first effect. Absent means unbound and is always held: the
   * current session of a key is not proof that it is the turn's session. */
  boundSessionFile?: string;
  /** Caller-proven: attaching (and any later continuation) cannot re-run an
   * extension hook whose effect may already have happened. Never defaulted. */
  hookBoundaryProven: boolean;
}

/** Pure attach/hold decision for one restored turn at the crash boundary between
 * the durable ledger result and the SDK's toolResult `message_end`. It attaches only
 * when turn ownership, same-session binding, a proven hook boundary and an exact
 * batch match (planTranscriptRecovery) all hold. It never executes tools. */
export function decideTranscriptRecovery(
  turn: Readonly<DurableTurn> | undefined,
  owner: Readonly<RecoveryOwnership>,
  manager: Pick<SessionManager, "getSessionFile" | "getBranch" | "getLeafId">,
  now = Date.now(),
): RecoveryDecision {
  if (!turn) return { action: "hold", reason: "turn-missing" };
  if (!owner.turnId || !owner.sessionKey || turn.id !== owner.turnId || turn.sessionKey !== owner.sessionKey)
    return { action: "hold", reason: "turn-owner-mismatch" };
  if (turn.state !== "running") return { action: "hold", reason: "turn-not-running" };
  if (turn.stopped) return { action: "hold", reason: "turn-stopped" };
  if (turn.takeoverTaskId !== undefined || turn.takeoverExecutionIds?.length) return { action: "hold", reason: "turn-taken-over" };
  if (turn.runRejectedAt !== undefined) return { action: "hold", reason: "run-rejected" };
  // preEffect proves nothing ran; the existing bounded retry owns that case.
  if (turn.preEffect) return { action: "hold", reason: "pre-effect" };
  const calls = turn.toolEvidence?.calls;
  if (!calls?.length) return { action: "hold", reason: "no-tool-evidence" };
  if (!owner.boundSessionFile) return { action: "hold", reason: "session-unbound" };
  const current = manager.getSessionFile();
  if (!current || path.resolve(current) !== path.resolve(owner.boundSessionFile)) return { action: "hold", reason: "session-mismatch" };
  if (owner.hookBoundaryProven !== true) return { action: "hold", reason: "hook-boundary-unproven" };
  const evidence: RecoveryCall[] = calls.map(call => ({
    id: call.id, name: call.name, state: call.state,
    ...(call.parentToolCallId !== undefined ? { parentToolCallId: call.parentToolCallId } : {}),
    ...(Object.hasOwn(call, "input") ? { input: structuredClone(call.input) } : {}),
    ...(call.result ? { result: structuredClone(call.result) } : {}),
  }));
  const plan = planTranscriptRecovery(manager, evidence, now);
  if (!plan) return { action: "hold", reason: "batch-unproven" };
  return { action: "attach", plan, evidence };
}
