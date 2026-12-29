/** Durable task and session data contracts; behavior remains in Harness. */
import type { TaskRef } from "./task-lifecycle.js";
import type { TaskPriority } from "./task-priority.js";
import type { RepetitionBudget } from "./repetition-budget.js";
import type { OperatorBudgetGrant } from "./natural-budget-reset.js";
import type { CronCheckpoint } from "./cron-checkpoint.js";
import type { Address, Inbound, RuntimeSession } from "./types.js";
import type { OutboxEntry } from "./delivery/outbox.js";

export interface PendingApproval {
  id: string;
  sessionKey: string;
  tool: string;
  input: unknown;
  resolve: (ok: boolean) => void;
}

export interface Recurring {
  /** Persistent identity: exact owner-control authorization and recurring single-flight ownership.
   * Legacy schedules acquire one before their next tick. */
  sourceId?: string;
  prompt: string;
  everyMs: number;
  nextAt: number;
  paused: boolean;
  /** /loop --times N */
  remaining?: number;
}

export interface Goal {
  text: string;
  criteria: string[];
  paused: boolean;
  turns: number;
}

export interface DurableTask {
  /** Agent-wide operator authority; this record is technical state only. */
  taskRef?: TaskRef;
  /** Operator-held background job at a durable work boundary. */
  backgroundPaused?: true;
  /** One-shot start time; consumed in the same checkpoint that admits the first turn. */
  backgroundStartAt?: number;
  backgroundInitialDelayMs?: number;
  backgroundSteering?: string;
  /** Order whose authorized turn deferred this follow-up job (bounded per order). */
  backgroundParent?: string;
  backgroundParentRef?: TaskRef;
  /** Child completion wakes an assessment, never an effect replay. */
  returnedToParent?: true;
  followUpEvidence?: Array<{ id: string; report: string }>;
  awaitingFollowUp?: true;
  /** Follow-up chain length from the original operator turn (job-from-job is bounded). */
  backgroundGeneration?: number;
  /** Carrier of open work left by a plain conversation turn (delegation or validated next step). */
  turnCarrier?: true;
  priorOperator?: string[];
  steering?: string[];
  /** Host-only recovery enrollment. Missing on pre-boundary history; models cannot enroll it. */
  recoveryEnrollment?: "current" | "held-legacy";
  /** Original checkpoint retained when automatic execution is held. */
  recoveryHeldState?: DurableTask["state"];
  /** Host read-only evidence epoch; not an execution grant or budget reset. */
  recoveryTranscriptFingerprint?: string;
  id: string;
  original: string;
  doneContract?: import("./done-contract.js").DoneContract;
  acceptanceDemands?: Array<{ gap: string; proof?: string; milestone?: string }>;
  /** Authentic order sources only; technical outcome revisions cannot re-arm a gap. */
  acceptanceSourceMark?: string;
  /** Explicit operator preference, retained independently of model context. */
  priority?: TaskPriority;
  state: "active" | "waiting" | "blocked" | "completed" | "stopped";
  next?: string;
  contextPreparation?: "compact" | "handover";
  depth: number;
  repetition?: RepetitionBudget;
  /** Recent independent justifications, not counter resets or working-model claims. */
  repetitionReviews?: string[];
  repetitionReviewFilter?: string;
  expiresAt?: number;
  anchor?: Inbound["completionAnchor"];
  /** Cron occurrence context; unfinished occurrences reopen this exact transcript. */
  runtimeSessionId?: string;
  /** Host-configured source identity inherited by occurrence continuations. */
  cronScope?: string;
  cronDefinition?: string;
  /** Exact host recurring source/configuration owning this unfinished mandate. */
  recurringSource?: string;
  /** Compare-and-set basis prevents an old unfinished occurrence replacing newer work. */
  cronCheckpointRevision?: number;
  /** Bounded result capsule only; full transcript/effect evidence stays retained. */
  cronComparison?: string;
  /** First-prompt comparison retained across pre-prompt yields/restart. */
  priorCronComparison?: { taskId: string; result: string };
  /** Settled answer for this task, never a neighbouring conversation turn. */
  lastReply?: string;
  /** Consecutive provider content-filter refusals; bounded host explanation only. */
  refusal?: { count: number; explanation: string };
  /** Closed host receipt only: no provider output, prompt, or tool payloads. */
  supervisorDecision?: { proposal?: "continue" | "waiting" | "blocked" | "completed";
    verdict: "continue" | "waiting" | "blocked" | "completed" | "unresolved";
    /** Bounded independent verification after a silent terminal result. */
    silentCompletionRecheck?: "admitted" | "exhausted";
    diagnostic?: import("./completion-check.js").CompletionDiagnostic;
    detail?: import("./validator.js").CompletionFailureDetail;
    /** Host reason for a non-decision, not a semantic denial or execution permit. */
    deferred?: "queued-input" | "interrupted" | "paused" | "stopping" | "unavailable" | "no-verdict";
    /** One-shot assessment receipt. Only recoveryAdmission grants execution. */
    dependencyHold?: { evidence: string; parentDepth?: number; reason: "assessment-claimed" | "global-hold" | "independent-next-proposed";
      next?: string } };
  /** Bounded untrusted task evidence, persisted independently of recent chat. */
  completionObservations?: import("./session-archive.js").ArchiveEntry[];
  /** Persisted host admission; inference dedup is not an execution permit. */
  recoveryAdmission?: { id: string; depth: number; next: string; original: string; expiresAt?: number;
    /** Operator-input watermark the admitting assessment saw; any newer operator input voids the admission. */
    operatorMark?: string;
    /** Host checked independent semantic justification at this exact admission. */
    repetitionReviewed?: true;
    /** Scheduler permission for this parent step only, never worker replay authority. */
    independent?: { evidence: string; taskId: string; sessionKey: string } };
  recoveryAttentionId?: string;
  /** Delivered blocker for children without task provenance (shared per session snapshot). */
  dependencyAttentionId?: string;
  /** Host-captured at task creation: unfinished executions without task provenance
   * that already existed, so they cannot be this task's children. Not effect evidence:
   * they stay fenced, reported and unchanged; later unscoped children still block. */
  preexistingUnscoped?: string[];
  /** Persist before inference; legacy claims without retry metadata remain fail-closed. */
  recoveryAssessment?: "claimed" | "decided";
  recoveryPolicyStamp?: string;
  /** Consecutive unusable assessments, including an in-flight crash reservation.
   * Used only for persisted backoff, never as a total attempt/authority limit. */
  recoveryRetry?: { attempts: number; nextAt: number; diagnostic?: import("./completion-check.js").CompletionDiagnostic;
    detail?: import("./validator.js").CompletionFailureDetail };
  /** `operatorMark`: operator-input watermark the waiting verdict saw (newer input → reassess, not recheck). */
  wait?: { reason: string; nextAt: number; deadline: number; operatorMark?: string };
  /** When the operator last saw this task's state (status notice or visible answer) while waiting. */
  waitNoticeAt?: number;
  /** Paused on an internal evidence gap; the next operator message re-arms one reassessment. */
  evidenceStalled?: true;
  /** Highest ledgered operator ingress sequence of the conversation when the order paused. Newer operator input that
   * never re-armed it was lost on its way: the host re-arms it itself, once per such input. */
  evidenceStalledSeq?: number;
  /** Consecutive host-continued turns of this task that ended silently (NO_REPLY) without any work, whichever
   * assessment path admitted them. The second one stops automatic work like an exhausted silent recheck. */
  silentTurns?: number;
  /** Consecutive automatic continuations that only looked at existing work. */
  idleTurns?: number;
  /** Order generation for which the single evidence-stalled question was already issued (never repeated). */
  evidenceQuestion?: number;
  /** Latest concrete acceptance gap the independent assessor named for a refused closure or uncertainty (not a chat prompt). */
  evidenceMissing?: string;
  /** This stalled order carries the conversation's one unanswered question (others pause silently). */
  evidenceAsked?: true;
  /** Legacy persisted question count; no new notices are emitted. */
  assessmentQuestions?: number;
  /** Host evidence policy under which this order stalled; a newer policy re-arms one reassessment. */
  evidencePolicy?: number;
  /** Order generation whose settled-but-unclosed completion was reconciled at startup (once). */
  evidenceReconciled?: number;
  /** Read-only closure reassessment owner: a "continue" verdict admits no work (backoff, then one question). */
  closureOnly?: true;
  /** Order generation whose evidence closure was settled session-side (notice issued once). */
  evidenceSettled?: number;
  /** Monotonic scheduler claims, independent of productive follow-up depth. */
  waitChecks?: number;
  lastWait?: DurableTask["wait"];
  termination?: "deadline_expired" | "productive_budget_exhausted" | "malformed_checkpoint" | "recovery_assessment_failed" | "operator_budget_reset";
  /** Stable durable outbox notice; never renews the task's authority or budget. */
  budgetAttentionId?: string;
  /** Queue namespace after reset; accepted IDs are never erased. */
  budgetEpoch?: string;
  /** Ledger turn of a stop that is persisted but not yet applied (cleared once stopTurn succeeded). */
  pendingStopTurn?: string;
  /** Task ids whose restored inputs are dropped until the stopped state was durably applied at startup. */
  stopFence?: string[];
  explicitBlocked?: boolean;
  /** Explicit operator start/stop of this order's work (/orders start|stop, host control); bounded audit, idempotent by request. */
  operatorControl?: Array<{ request: string; action: "start" | "stop"; actor: string; at: number }>;
  budgetReceipts?: Array<{ request: string; action: "reset" | "resume" | "reset-resume"; actor: string; at: number;
    expected: string; before: { depth: number; repetition?: RepetitionBudget; recoveryRetry?: DurableTask["recoveryRetry"];
      recoveryAssessment?: DurableTask["recoveryAssessment"]; recoveryAttentionId?: string;
      budgetAttentionId?: string; termination?: string; state: DurableTask["state"] } }>;
}

/** Content-free owner-process inspection; not an authorization or transcript API. */
export interface SessionObservation {
  running: boolean;
  prompting: boolean;
  queued: number;
  /** Inputs with a durable topic-labeling intent, active or held after an unknown outcome. */
  topicLabelingUnknown: number;
  paused: boolean;
  /** Most recent suspected inactivity, not proof of a stalled or still-running turn. */
  inactivityDiagnostic?: { observedAt: number };
  tasks: Record<DurableTask["state"], number>;
}

export interface SessionState {
  /** Full authenticated chat messages, not the truncated completion preview. */
  operatorTurns?: { sender?: string; channel?: string; messages: Array<{ id: string; text: string }> };
  key: string;
  task?: DurableTask;
  /** Retained mandates, independent of the most recent channel message. */
  tasks?: DurableTask[];
  /** Historical generated inbox entries retained by the upgrade boundary, never pumped. */
  heldRecoveryInputs?: Inbound[];
  /** Delivery IDs known to have been rejected before native delivery. */
  rejectedNativeInputs?: Record<string, string>;
  completionRecent?: NonNullable<Inbound["completionContext"]>["recent"];
  statusDelivered?: Record<string, string>;
  /** Most recent main-turn silence observation; not a failure or a stop. */
  inactivityDiagnostic?: { turnId: string; observedAt: number };
  hashtags?: import("./hashtags.js").HashtagReference[];
  /** Language the operator last wrote in here (BCP 47); presentation of host notices only. */
  operatorLanguage?: string;
  operatorBudgetGrants?: OperatorBudgetGrant[];
  session?: RuntimeSession;
  opening?: Promise<RuntimeSession>;
  queue: Inbound[];
  running: boolean;
  replyTo?: Address;
  heartbeat?: Recurring;
  heartbeatDisabled?: boolean;
  /** Interrupted stop must finish child revocation before startup admission. */
  stopPending?: boolean;
  resetPending?: boolean;
  resetSources?: string[];
  sourceOwner?: string;
  cronCheckpoint?: CronCheckpoint;
  loop?: Recurring;
  goal?: Goal;
  /** Jobs mode: the agent's working checklist for this chat (plugin_tasks propose-plan without a stored order). */
  chatPlan?: import("./task-lifecycle.js").TaskTodo[];
  /** Last user/channel input (for /retry). */
  lastInput?: Inbound;
  /** Input of the turn currently running. */
  current?: Inbound;
  /** The runtime prompt itself is in progress (narrower than `current`). */
  prompting?: boolean;
  /** The running turn was cancelled on request (API stop): finish it as cancelled. */
  cancelling?: Inbound;
  /** The turn whose runtime prompt already returned (too late to cancel). */
  prompted?: Inbound;
  /** Inputs steered into the running turn; durable until that turn completes. */
  steered?: Inbound[];
  /** Turn finished but its inbox→outbox transition is not yet saved. */
  unsaved?: boolean;
  /** Finished replies not yet delivered (persisted; retried without re-running the turn). */
  outbox: OutboxEntry[];
  lastActivity: number;
}
