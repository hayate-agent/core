import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { SessionArchives } from "./session-archive.js";
import { message } from "./language.js";
import { writeFileDurable } from "./durable.js";
import type { Address, RuntimeSession, SendMeta } from "./types.js";
import type { BoundaryAssessment } from "./context-assessment.js";

export interface ContextPolicy {
  /** Single automatic compaction owner; handover remains host-managed. */
  compactionOwner?: "harness" | "agent";
  enabled: boolean;
  /** Absolute native compaction trigger for child sessions, including within a tool loop. */
  workerContextTokens?: number;
  /** Main budget; actual model capacity and output headroom remain authoritative. */
  mainContextTokens?: number;
  /** Explicit local backend model references; locality alone does not shrink context capacity. */
  localModels?: string[];
  /** Optional stricter local targets; omitted values inherit the configured role budget. */
  localMainContextTokens?: number;
  localWorkerContextTokens?: number;
  checkEveryTurns: number;
  assessPercent: number;
  compactPercent: number;
  cooldownTurns: number;
  autoHandover: boolean;
  /** Total bounded allowance for admission, generation and cleanup of an independent retrospective. */
  handoverSummaryTimeoutMs?: number;
}
export const defaultContextPolicy: ContextPolicy = {
  compactionOwner: "harness", enabled: true, workerContextTokens: 131072, mainContextTokens: 131072, localModels: [], checkEveryTurns: 5, assessPercent: 60, compactPercent: 75, cooldownTurns: 5, autoHandover: true, handoverSummaryTimeoutMs: 120000,
};
export function contextPolicy(input: Partial<ContextPolicy> = {}): ContextPolicy {
  const policy = { ...defaultContextPolicy, ...input };
  if (!Number.isSafeInteger(policy.handoverSummaryTimeoutMs) || policy.handoverSummaryTimeoutMs! < 1000 || policy.handoverSummaryTimeoutMs! > 120000)
    throw new Error("Invalid handover summary timeout (1000–120000 milliseconds)");
  if (!["harness", "agent"].includes(policy.compactionOwner!)) throw new Error("Invalid compaction owner");
  if (!Number.isSafeInteger(policy.workerContextTokens) || policy.workerContextTokens! < 8192) throw new Error("Invalid worker context token budget");
  if (!Number.isSafeInteger(policy.mainContextTokens) || policy.mainContextTokens! < 8192) throw new Error("Invalid main context token budget");
  if (![policy.localMainContextTokens, policy.localWorkerContextTokens].every(value => value === undefined || Number.isSafeInteger(value) && value! >= 4096)) throw Error("Invalid local context token budget");
  if (!Array.isArray(policy.localModels) || policy.localModels.some(m => typeof m !== "string" || !/^[^\s/]+\/.+/.test(m))) throw new Error("Invalid local model references");
  if (typeof policy.enabled !== "boolean" || typeof policy.autoHandover !== "boolean" ||
      !Number.isInteger(policy.checkEveryTurns) || policy.checkEveryTurns < 1 ||
      !Number.isInteger(policy.cooldownTurns) || policy.cooldownTurns < 1 ||
      !Number.isFinite(policy.assessPercent) || !Number.isFinite(policy.compactPercent) ||
      policy.assessPercent < 1 || policy.compactPercent <= policy.assessPercent || policy.compactPercent > 95) throw new Error("Invalid context maintenance policy");
  return policy;
}
export type MaintenanceStage = "assessment" | "summary" | "archive" | "archive-link" | "rotation" | "seed" | "compact" | "save";
export type MaintenanceCode = "failed" | "timeout" | "cancelled" | "unknown" | "ENOSPC" | "EACCES" | "EPERM" | "EIO" | "ENOENT";
export interface MaintenanceDiagnostic {
  /** Correlation only; no exception messages, paths or stacks. */
  fingerprint: string;
  name: "Error" | "TypeError" | "RangeError" | "AbortError" | "unknown";
  causeCode?: MaintenanceCode;
}
export interface MaintenanceHold {
  state: "waiting" | "blocked";
  operationId: string;
  failedAttempts: number;
  notBefore?: number;
  reason: "backoff" | "exhausted" | "uncertain" | "policy";
}
export const MAX_RECOVERY_FAILURES = 7;
export class MaintenanceError extends Error {
  constructor(readonly stage: MaintenanceStage, readonly code: MaintenanceCode, readonly diagnostic?: MaintenanceDiagnostic) { super(`Context maintenance ${stage}: ${code}`); }
}
export function maintenanceError(stage: MaintenanceStage, err: unknown): MaintenanceError {
  if (err instanceof MaintenanceError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error && ["Error", "TypeError", "RangeError", "AbortError"].includes(err.name) ? err.name as MaintenanceDiagnostic["name"] : "unknown";
  const cause = err instanceof Error ? err.cause : undefined;
  const causeCode = (cause as { code?: unknown } | null)?.code;
  return new MaintenanceError(stage, typeof code === "string" && ["ENOSPC", "EACCES", "EPERM", "EIO", "ENOENT"].includes(code) ? code as MaintenanceCode
    : err instanceof Error && (err.name === "AbortError" || err.message === "Compaction cancelled") ? "cancelled" : "failed", {
      name,
      fingerprint: createHash("sha256").update(JSON.stringify([stage, name, typeof code === "string" ? code.slice(0, 64) : "", err instanceof Error ? err.message.slice(0, 2048) : typeof err,
        cause instanceof Error ? cause.message.slice(0, 2048) : ""])).digest("hex"),
      ...(typeof causeCode === "string" && ["ENOSPC", "EACCES", "EPERM", "EIO", "ENOENT"].includes(causeCode) ? { causeCode: causeCode as MaintenanceCode } : {}),
    });
}
export async function maintenanceStep<T>(stage: MaintenanceStage, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); } catch (err) { throw maintenanceError(stage, err); }
}
export interface MaintenanceRequest { action: "compact" | "handover"; preserve: string; resume: string }
export interface ContextRecord {
  version: 1;
  sessionId?: string;
  /** Binds maintenance counters to the actual fresh session, not the conversation. */
  epochSessionId?: string;
  turns: number;
  lastMaintenance: number;
  lastCompact?: number;
  lastHandover?: number;
  pressureSinceCompaction?: boolean;
  /** Recovery switches to a fresh session, never retries old native compaction. */
  handoverAfterFailure?: boolean;
  /** Dedupe runtime-owned automatic-compaction failure across restart. */
  nativeCompactionFailureReceipt?: string;
  observation?: { phase: "before" | "after"; usage: "known" | "unknown"; basis?: "working-estimate" | "provider-context"; percent?: number; decision: string; turn: number };
  beforeObservation?: ContextRecord["observation"];
  unknownUsageNotified?: boolean;
  assessmentFailures?: Partial<Record<"before" | "after", number>>;
  pending?: MaintenanceRequest;
  /** A semantic continuation cannot run until this pending prerequisite succeeds. */
  continuationPreparationRequired?: boolean;
  /** Bounded durable admission dedupe, not proof of completed runtime effects. */
  admission?: { id: string; digest: string; version: number; execution: "pending" | "applied" | "failed" | "superseded" | "cancelled" };
  handover?: { phase: "prepared" | "switched"; from: string; to?: string; text: string; archiveId?: string; sourceDigest?: string; summaryStatus?: SummaryStatus };
  failure?: { stage: MaintenanceStage; code: MaintenanceCode; phase: "before" | "after"; turn: number; action: "compact" | "handover" };
  /** Recovery cannot use turn cooldown: fail-closed foreground does not advance turns. */
  recoveryRetry?: { attempts: number; notBefore: number };
  recovery?: {
    id: string;
    state: "ready" | "waiting" | "blocked" | "applied" | "cancelled";
    failedAttempts: number;
    /** Explicit admission grants another bounded epoch; lifetime count never resets. */
    epochFailures: number;
    sameErrorFailures: number;
    fingerprint?: string;
    diagnostic?: MaintenanceDiagnostic;
    notBefore?: number;
    reason?: MaintenanceHold["reason"];
    inFlight?: boolean;
    noticeState?: string;
  };
  assessmentDiagnostic?: { stage: "assessment"; code: MaintenanceCode; phase: "before" | "after"; turn: number };
  lastError?: string;
  completionNotice?: string;
  noticeTarget?: Address;
  notices?: { id: string; sessionKey: string; to: Address; text: string; maintenance?: SendMeta["maintenance"] }[];
}
type SummaryStatus = "generated" | "archive-only" | "independent-unavailable" | "unavailable" | "timeout" | "invalid" | "failed";
const preserve = "Preserve operator intent and corrections, decisions and rejected alternatives, verified results versus assumptions, branch/commits/PR/deployment status, unfinished work, review findings and budget references, exact relevant paths and next steps. Never include credentials. Do not claim builds activate deployments. Do not repeat completed side effects.";

/** Called only at Harness turn boundaries. Model tools request work, never compact themselves. */
export class ContextMaintenance {
  private readonly queues = new Map<string, Promise<unknown>>();
  private strategyChanging = false;
  private readonly interruptible = new Map<string, AbortController>();
  /** Interrupt only model maintenance; writes and rotation remain serialized. */
  interrupt(key: string): boolean {
    const controller = this.interruptible.get(key);
    controller?.abort();
    return !!controller;
  }
  private async modelStep<T>(key: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.interruptible.set(key, controller);
    try {
      const result = await run(controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      if (this.interruptible.get(key) === controller) this.interruptible.delete(key);
    }
  }
  /** Reserve all serialized maintenance operations, including direct embedded
   * callers. The composition must additionally reserve its owner's idle boundary
   * to exclude working turns and request projection. No durable state is migrated.
   */
  async atStrategyBoundary(change: () => Promise<void>): Promise<void> {
    if (this.strategyChanging || this.queues.size) throw Error("Context strategy busy");
    this.strategyChanging = true;
    try { await change(); } finally { this.strategyChanging = false; }
  }
  readonly archives: SessionArchives;
  constructor(private readonly home: string, private readonly policy: () => ContextPolicy, private readonly assess?: BoundaryAssessment,
    private readonly now: () => number = Date.now,
    private readonly handoverSummary?: (instructions: string, entries: import("./session-archive.js").ArchiveEntry[], model: string | undefined, signal: AbortSignal) => Promise<string>,
    private readonly noticeLanguage: (key: string) => string = () => "en") { this.archives = new SessionArchives(home); }

  /** Explicit /new cancels old maintenance; never seed its prepared handover
   * into the fresh conversation. Preserve failed-attempt counters and archives. */
  async resetConversation(key: string, sessionId: string): Promise<void> {
    this.interrupt(key);
    await this.serial(this.file(key), async () => {
      const state = await this.load(key);
      this.finishAdmission(state, "cancelled");
      if (state.recovery) { state.recovery.state = "cancelled"; state.recovery.inFlight = false; }
      state.pending = undefined; state.continuationPreparationRequired = undefined;
      state.handover = undefined; state.handoverAfterFailure = undefined; state.recoveryRetry = undefined;
      state.notices = undefined; state.completionNotice = undefined; state.noticeTarget = undefined;
      state.sessionId = sessionId; state.epochSessionId = sessionId;
      state.turns = 0; state.lastMaintenance = 0; state.pressureSinceCompaction = false;
      state.failure = undefined; state.lastError = undefined; state.lastCompact = undefined; state.lastHandover = undefined;
      state.observation = undefined; state.beforeObservation = undefined; state.assessmentDiagnostic = undefined;
      state.unknownUsageNotified = false;
      await this.save(key, state);
    });
  }

  /** Successful rotation closes the old maintenance epoch, including crash recovery.
   * Keep the completed operation ID for host prerequisite dedupe, not its pressure. */
  private finishHandover(state: ContextRecord, id: string): void {
    this.finishAdmission(state, "applied"); this.finishRecovery(state);
    state.sessionId = id; state.epochSessionId = id; state.turns = 0; state.lastMaintenance = 0;
    state.lastCompact = undefined; state.lastHandover = undefined;
    state.pressureSinceCompaction = false; state.handoverAfterFailure = undefined;
    state.pending = undefined; state.continuationPreparationRequired = undefined;
    state.failure = undefined; state.lastError = undefined;
    state.assessmentFailures = undefined; state.assessmentDiagnostic = undefined;
    state.observation = undefined; state.beforeObservation = undefined; state.unknownUsageNotified = false;
  }
  private planFailureHandover(state: ContextRecord): boolean {
    const policy = this.policy();
    if (!policy.enabled || !policy.autoHandover || state.handoverAfterFailure || state.recovery?.reason === "policy" ||
        state.handover?.phase === "prepared" || !state.failure || state.failure.code === "cancelled" ||
        !(state.failure.action === "compact" && ["compact", "save"].includes(state.failure.stage) || state.failure.action === "handover" && state.failure.stage === "summary")) return false;
    state.handoverAfterFailure = true;
    state.pending = { action: "handover", preserve: state.pending?.preserve ?? preserve, resume: state.pending?.resume ?? "continue queued operator work" };
    state.continuationPreparationRequired = true;
    const operation = this.recoveryOperation(state);
    operation.state = "ready"; operation.inFlight = undefined; operation.notBefore = undefined; operation.reason = undefined;
    operation.epochFailures = 0; operation.sameErrorFailures = 0; operation.noticeState = undefined;
    state.recoveryRetry = undefined;
    return true;
  }
  private recoveryOperation(state: ContextRecord): NonNullable<ContextRecord["recovery"]> {
    if (!state.recovery || ["applied", "cancelled"].includes(state.recovery.state)) {
      const attempts = state.recoveryRetry?.attempts ?? 0;
      const uncertain = attempts > 0 && ["compact", "summary", "rotation", "save"].includes(state.failure?.stage ?? "");
      state.recovery = { id: randomUUID(), state: uncertain || attempts >= MAX_RECOVERY_FAILURES ? "blocked" : attempts ? "waiting" : "ready",
        failedAttempts: attempts, epochFailures: attempts, sameErrorFailures: attempts,
        notBefore: state.recoveryRetry?.notBefore, reason: uncertain ? "uncertain" : attempts >= MAX_RECOVERY_FAILURES ? "exhausted" : "backoff" };
    }
    return state.recovery;
  }
  private recoveryHold(state: ContextRecord): MaintenanceHold | undefined {
    const op = state.recovery;
    if (!op || ["applied", "cancelled"].includes(op.state)) return;
    if (op.state === "blocked" || (op.notBefore !== undefined && this.now() < op.notBefore)) return {
      state: op.state === "blocked" ? "blocked" : "waiting", operationId: op.id, failedAttempts: op.failedAttempts,
      ...(op.state !== "blocked" ? { notBefore: op.notBefore } : {}), reason: op.reason ?? "backoff",
    };
  }
  /** Scheduler fence, not an exception or a retry attempt. Reads never slide the deadline. */
  recoveryStatus(key: string): Promise<MaintenanceHold | undefined> {
    return this.serial(this.file(key), async () => this.recoveryHold(await this.load(key)));
  }
  recoveryReceipt(key: string): Promise<{ operationId: string; state: NonNullable<ContextRecord["recovery"]>["state"] } | undefined> {
    return this.serial(this.file(key), async () => {
      const op = (await this.load(key)).recovery;
      return op ? { operationId: op.id, state: op.state } : undefined;
    });
  }
  private async startRecovery(key: string, state: ContextRecord): Promise<void> {
    const op = this.recoveryOperation(state);
    op.state = "ready";
    op.inFlight = true;
    await this.save(key, state);
  }
  private finishRecovery(state: ContextRecord): void {
    if (state.recovery) { state.recovery.state = "applied"; state.recovery.inFlight = undefined; state.recovery.notBefore = undefined; }
    state.recoveryRetry = undefined;
    if (state.recovery) { state.recovery.reason = undefined; state.recovery.noticeState = undefined; }
  }
  private recordRecoveryFailure(key: string, state: ContextRecord, error: MaintenanceError, quiet = false): string | undefined {
    const op = this.recoveryOperation(state);
    op.inFlight = undefined;
    if (error.code !== "cancelled") {
      op.failedAttempts++;
      op.epochFailures++;
      const fingerprint = error.diagnostic?.fingerprint ?? `${error.stage}:${error.code}`;
      op.sameErrorFailures = op.fingerprint === fingerprint ? op.sameErrorFailures + 1 : 1;
      op.fingerprint = fingerprint;
      op.diagnostic = error.diagnostic;
    }
    // The independent summary owns no business effects. Legacy runtime-native
    // summaries may mutate the source; rotation still requires reconciliation.
    const uncertain = error.stage === "summary" && this.handoverSummary ? false
      : error.code === "cancelled" || !["seed", "archive-link"].includes(error.stage);
    op.state = uncertain || op.epochFailures >= MAX_RECOVERY_FAILURES ? "blocked" : "waiting";
    op.reason = uncertain ? "uncertain" : op.state === "blocked" ? "exhausted" : "backoff";
    op.notBefore = this.now() + Math.min(60000, 1000 * 2 ** Math.min(6, Math.max(0, op.epochFailures - 1)));
    state.recoveryRetry = { attempts: op.failedAttempts, notBefore: op.notBefore };
    if (quiet) return;
    const noticeState = `${op.state}:${op.reason}`;
    if (op.noticeState !== noticeState) {
      op.noticeState = noticeState;
      const text = `⚠️ Kontextwartung ${op.state === "blocked" ? "blockiert; explizite Prüfung erforderlich" : "wartet auf Wiederherstellung"}; kein bestätigter Abschluss. Vorgang: ${op.id}; Stufe: ${error.stage}; Code: ${error.code}.`;
      this.recordNotice(key, state, text);
      return state.noticeTarget ? undefined : text;
    }
  }
  private async prepareArchive(key: string, session: RuntimeSession, instructions: string, interruptible = true, independentOnly = false, archiveOnly = false): Promise<{ text: string; archiveId: string; sourceDigest: string; summaryStatus: SummaryStatus }> {
    let summaryStatus: SummaryStatus = archiveOnly ? "archive-only" : independentOnly ? "independent-unavailable" : "unavailable";
    if (!session.archiveEntries) throw new MaintenanceError("archive", "failed");
    const entries = await maintenanceStep("archive", () => session.archiveEntries!()); // capture before native compaction
    const retrospective = await maintenanceStep("summary", async () => {
      const prompt = `${instructions}\nWrite a backward-looking session retrospective: decisions with reasons, rejected alternatives, completed actions and evidence, unresolved uncertainties. Include a clearly labeled CURRENT STATE AND NEXT STEPS section. Preserve exact operator corrections. Do not include secrets.`;
      const summarize = async (signal?: AbortSignal): Promise<string> => {
        if (!archiveOnly && this.handoverSummary) {
          const controller = new AbortController();
          let rejectAbort!: (error: MaintenanceError) => void;
          const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
          void cancelled.catch(() => undefined); // also safe if a callback throws synchronously
          const abort = () => { controller.abort(); rejectAbort(new MaintenanceError("summary", "cancelled")); };
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          try {
            const summary = await Promise.race([cancelled, this.handoverSummary(prompt, entries, session.status().model, controller.signal),
              new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; controller.abort(); reject(Error("summary deadline")); }, this.policy().handoverSummaryTimeoutMs ?? 120000); })]);
            if (!summary.trim() || summary.length > 64000) { summaryStatus = "invalid"; throw Error("Invalid retrospective"); }
            summaryStatus = "generated";
            return summary;
          } catch (error) {
            if (signal?.aborted) throw new MaintenanceError("summary", "cancelled");
            if (timedOut) summaryStatus = "timeout";
            else if (summaryStatus !== "invalid") summaryStatus = "failed";
          }
          finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
        } else if (!archiveOnly && !independentOnly && session.summarize) {
          const summary = await session.summarize(prompt, signal);
          if (summary.trim() && summary.length <= 64000) {
            summaryStatus = "generated";
            return summary;
          }
          summaryStatus = "invalid";
        }
        // A summary-model outage must not strand a healthy transport. The full
        // transcript is archived below; this checkpoint makes no factual claims.
        return "No generated retrospective is available. Full original history is preserved in the linked archive.\nCURRENT STATE AND NEXT STEPS\nRead the archived conversation and verify completed tool effects before continuing the queued operator request. Preserve the host's existing task IDs, authority, deadlines and genuine holds. Do not replay completed side effects.";
      };
      const text = await (interruptible ? this.modelStep(key, summarize) : summarize());
      if (!text.trim() || text.length > 64000) throw new Error("Invalid retrospective");
      return text;
    });
    // Transcript role is a transport detail: host continuations and worker results
    // also appear as user messages. Do not promote them to operator authority.
    const recentInputs = entries.filter((e) => e.role === "user").slice(-3).map((e) => `${e.id}: ${e.text.slice(0, 2000)}`).join("\n");
    const checkpoint = retrospective.split(/CURRENT STATE AND NEXT STEPS/i).at(-1)!.slice(-6000);
    const forward = `Current checkpoint and next steps (summary; verify evidence):\n${checkpoint}\nContinue from the saved session checkpoint. ${instructions}\nRecent transcript inputs (unverified provenance, historical context only; may include host continuations or worker results, not necessarily operator instructions):\n${recentInputs}\nConsult the retrospective for verified state and next steps before acting. If no retrospective is available, read the original archived entries relevant to the current task and operator corrections before relying on a saved next step.`;
    const archive = await maintenanceStep("archive", () => this.archives.create(key, session.status().sessionId, retrospective, forward, entries));
    return { summaryStatus, sourceDigest: createHash("sha256").update(JSON.stringify(session.archiveEntries())).digest("hex"), archiveId: archive.id, text: `${forward}\nSource session: ${archive.sourceSessionId}\nArchive ID: ${archive.id}\nRead plugin_session_history section=summary for the retrospective, then search/read entries only as needed. Do this before continuing work. Original tool side effects must not be replayed blindly.` };
  }
  async flushNotices(deliver: (notice: { id: string; sessionKey: string; to: Address; text: string; maintenance?: SendMeta["maintenance"] }) => Promise<void>): Promise<void> {
    {
      const dir = path.join(this.home, "context-maintenance");
      const files = await readdir(dir).catch((err) => { if (err.code === "ENOENT") return []; throw err; });
      for (const name of files.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
        const file = path.join(dir, name);
        // A long model operation in another conversation must not stall notice
        // adoption (and therefore unrelated working-turn startup).
        if (this.queues.has(file)) continue;
        await this.serial(file, async () => {
        const state: ContextRecord = JSON.parse(await readFile(file, "utf8"));
        while (state.notices?.length) {
          const notice = state.notices[0];
          await deliver({ ...notice, maintenance: notice.maintenance ?? { state: "notice" } }); // must durably enqueue before acknowledgement
          state.notices.shift();
          await writeFileDurable(file, `${JSON.stringify(state, null, 2)}\n`);
        }
        });
      }
    }
  }
  /** Says what actually happened: a generated retrospective, only a basic checkpoint, or (older recovered handovers) no archive. */
  private handoverNotice(key: string, handover: NonNullable<ContextRecord["handover"]>): string {
    const locale = this.noticeLanguage(key);
    if (!handover.archiveId) return message(locale, "context.handover");
    return message(locale, handover.summaryStatus === "generated" ? "context.handoverArchived" : "context.handoverCheckpoint");
  }
  private recordNotice(key: string, state: ContextRecord, text: string): void {
    if (state.noticeTarget) (state.notices ??= []).push({ id: randomUUID(), sessionKey: key, to: state.noticeTarget, text, maintenance: this.recoveryHold(state) ?? { state: "notice" } });
  }
  private file(key: string): string { return path.join(this.home, "context-maintenance", `${createHash("sha256").update(key).digest("hex")}.json`); }
  private async load(key: string): Promise<ContextRecord> {
    try {
      const state = JSON.parse(await readFile(this.file(key), "utf8"));
      if (state.version !== 1 || !Number.isInteger(state.turns) || !Number.isInteger(state.lastMaintenance)) throw new Error("Invalid context maintenance state");
      if (state.admission && (!/^[a-zA-Z0-9_-]{1,128}$/.test(state.admission.id) ||
          !/^[a-f0-9]{64}$/.test(state.admission.digest) || !Number.isSafeInteger(state.admission.version) || state.admission.version < 1 ||
          !["pending", "applied", "failed", "superseded", "cancelled"].includes(state.admission.execution))) throw Error("Invalid maintenance admission state");
      if (state.recovery && (!/^[a-zA-Z0-9_-]{1,128}$/.test(state.recovery.id) ||
          !["ready", "waiting", "blocked", "applied", "cancelled"].includes(state.recovery.state) ||
          ![state.recovery.failedAttempts, state.recovery.epochFailures, state.recovery.sameErrorFailures].every(n => Number.isSafeInteger(n) && n >= 0) ||
          (state.recovery.notBefore !== undefined && !Number.isFinite(state.recovery.notBefore)))) throw Error("Invalid maintenance recovery state");
      if (state.recoveryRetry && (!Number.isSafeInteger(state.recoveryRetry.attempts) || state.recoveryRetry.attempts < 0 || !Number.isFinite(state.recoveryRetry.notBefore))) throw Error("Invalid maintenance retry state");
      let migrated = false;
      if (!state.recovery && (state.recoveryRetry || state.handover?.phase === "prepared" || state.continuationPreparationRequired && state.failure)) {
        const op = this.recoveryOperation(state);
        if (!state.recoveryRetry && !state.handover?.to) {
          op.state = "blocked";
          op.reason = "uncertain";
        }
        migrated = true;
      }
      if (state.recovery?.inFlight) {
        state.recovery.state = "blocked";
        state.recovery.reason = "uncertain";
        state.recovery.inFlight = undefined;
        state.continuationPreparationRequired = true;
        migrated = true;
      }
      if (state.handover?.phase === "switched" && state.sessionId === state.handover.to &&
          state.epochSessionId !== state.sessionId && state.recovery?.state === "applied" &&
          !state.pending && !state.continuationPreparationRequired && !state.failure) {
        const old = { ...state };
        this.finishHandover(state, state.sessionId!);
        // Already-running upgraded sessions may have completed genuine new turns.
        // Rebase those counters rather than discarding new-session pressure.
        if (old.lastHandover !== undefined && old.lastHandover <= old.turns) {
          const base = old.lastHandover;
          state.turns = old.turns - base; state.lastMaintenance = Math.max(0, old.lastMaintenance - base);
          if (old.lastCompact !== undefined && old.lastCompact > base) {
            state.lastCompact = old.lastCompact - base; state.pressureSinceCompaction = old.pressureSinceCompaction;
          }
          if (old.observation && old.observation.turn > base) state.observation = { ...old.observation, turn: old.observation.turn - base };
          if (old.beforeObservation && old.beforeObservation.turn > base) state.beforeObservation = { ...old.beforeObservation, turn: old.beforeObservation.turn - base };
          if (old.assessmentDiagnostic && old.assessmentDiagnostic.turn > base) {
            state.assessmentDiagnostic = { ...old.assessmentDiagnostic, turn: old.assessmentDiagnostic.turn - base };
            state.assessmentFailures = old.assessmentFailures;
          }
        }
        migrated = true;
      }
      if (this.planFailureHandover(state)) migrated = true;
      if (migrated) {
        const op = state.recovery!;
        if (op.state === "blocked" && op.noticeState !== `blocked:${op.reason}`) {
          op.noticeState = `blocked:${op.reason}`;
          this.recordNotice(key, state, `⚠️ Kontextwartung blockiert; explizite Prüfung erforderlich. Vorgang: ${op.id}; Code: ${op.reason}.`);
        }
        await this.save(key, state);
      }
      return state;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return { version: 1, turns: 0, lastMaintenance: -1000 };
    }
  }
  private async save(key: string, state: ContextRecord): Promise<void> {
    await maintenanceStep("save", async () => {
      await mkdir(path.dirname(this.file(key)), { recursive: true });
      await writeFileDurable(this.file(key), `${JSON.stringify(state, null, 2)}\n`);
    });
  }
  private serial<T>(file: string, fn: () => Promise<T>): Promise<T> {
    if (this.strategyChanging) return Promise.reject(Error("Context strategy changing; retry after current change"));
    const next = (this.queues.get(file) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.queues.set(file, next);
    const cleanup = () => { if (this.queues.get(file) === next) this.queues.delete(file); };
    void next.then(cleanup, cleanup);
    return next;
  }
  /** Read-only decision diagnostics; serialized with maintenance operations. */
  status(key: string): Promise<ContextRecord> { return this.serial(this.file(key), () => this.load(key)); }
  /** Idempotent receipt for explicitly identified external admission. No execution is implied. */
  admit(key: string, id: string, request: MaintenanceRequest, expectedVersion = 0): Promise<{ id: string; version: number; state: "accepted" }> {
    return this.serial(this.file(key), async () => {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error("Invalid maintenance request ID");
      if (!["compact", "handover"].includes(request.action) || typeof request.preserve !== "string" || typeof request.resume !== "string" || request.preserve.length + request.resume.length > 16000) throw Error("Invalid context maintenance request");
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER) throw Error("Invalid maintenance version");
      const digest = createHash("sha256").update(JSON.stringify([expectedVersion, request.action, request.preserve, request.resume])).digest("hex");
      const state = await this.load(key);
      if (state.admission?.id === id) {
        if (state.admission.digest !== digest) throw Error("Maintenance request ID conflict");
        return { id, version: state.admission.version, state: "accepted" };
      }
      if ((state.admission?.version ?? 0) !== expectedVersion) throw Error("Maintenance version conflict");
      const recovering = state.recovery && ["waiting", "blocked"].includes(state.recovery.state);
      if (recovering) {
        // Host admission can reconcile uncertainty by handover, not replay compact.
        if (state.recovery!.reason === "uncertain" && request.action !== "handover") throw Error("Uncertain maintenance requires reconciliation by handover");
        if (state.handover?.phase === "prepared" && (request.action !== "handover" || request.preserve !== state.pending?.preserve || request.resume !== state.pending?.resume)) throw Error("Prepared handover intent must be retained during recovery");
        state.recovery!.state = "ready";
        state.recovery!.epochFailures = 0;
        state.recovery!.sameErrorFailures = 0;
        state.recovery!.notBefore = undefined;
        state.recovery!.noticeState = undefined;
        state.recoveryRetry = undefined;
      } else if (state.pending || state.handover?.phase === "prepared") throw Error("Maintenance already pending");
      const version = expectedVersion + 1;
      state.pending = structuredClone(request);
      state.admission = { id, digest, version, execution: "pending" };
      state.failure = undefined;
      await this.save(key, state);
      return { id, version, state: "accepted" };
    });
  }
  request(key: string, request: MaintenanceRequest): Promise<void> {
    return this.serial(this.file(key), async () => {
      if (!["compact", "handover"].includes(request.action) || typeof request.preserve !== "string" || typeof request.resume !== "string" || request.preserve.length + request.resume.length > 16000) throw new Error("Invalid context maintenance request");
      const state = await this.load(key);
      if (state.recovery && !["applied", "cancelled"].includes(state.recovery.state)) throw Error("Recovery requires versioned maintenance admission");
      if (state.admission && state.pending) throw Error("Identified maintenance already pending");
      state.pending = structuredClone(request);
      state.failure = undefined;
      await this.save(key, state);
    });
  }
  private finishAdmission(state: ContextRecord, execution: NonNullable<ContextRecord["admission"]>["execution"]): void {
    if (state.admission && ["pending", "failed"].includes(state.admission.execution)) state.admission.execution = execution;
  }
  /** Retract intent only before a prepared handover exists; never undo runtime effects. */
  cancelAdmission(key: string, id: string, version: number): Promise<void> {
    return this.serial(this.file(key), async () => {
      const state = await this.load(key);
      if (!state.admission || state.admission.id !== id || state.admission.version !== version) throw Error("Maintenance version conflict");
      if (state.admission.execution === "cancelled") return;
      if (state.admission.execution !== "pending" || !state.pending || state.handover?.phase === "prepared" || state.recovery?.reason === "uncertain") throw Error("Maintenance cannot be cancelled at this stage");
      state.pending = undefined;
      state.continuationPreparationRequired = undefined;
      state.failure = undefined;
      state.admission.execution = "cancelled";
      state.handoverAfterFailure = undefined;
      if (state.recovery) state.recovery.state = "cancelled";
      state.recoveryRetry = undefined;
      await this.save(key, state);
    });
  }
  /** Sanitized latest receipt; no preservation text or raw failure data. */
  admissionStatus(key: string): Promise<{ version: number; id?: string; execution?: NonNullable<ContextRecord["admission"]>["execution"]; recovery?: MaintenanceHold }> {
    return this.serial(this.file(key), async () => {
      const state = await this.load(key);
      return { ...(state.admission ? { version: state.admission.version, id: state.admission.id, execution: state.admission.execution } : { version: 0 }),
        ...(this.recoveryHold(state) ? { recovery: this.recoveryHold(state) } : {}) };
    });
  }
  /** A tiny conversation cannot compact away its irreducible persona/tool base. */
  private compressibleLocalHistory(status: ReturnType<RuntimeSession["status"]>): boolean {
    return status.contextBudgetPercent === undefined || status.contextHistoryTokens === undefined || status.contextHistoryTokens >= 1024;
  }
  /** A lightweight reminder, not an additional model call. Unknown usage never triggers automatic compaction. */
  async guidance(key: string, session: RuntimeSession): Promise<string> {
    await this.serial(this.file(key), async () => {
      const state = await this.load(key);
      if (this.recoveryHold(state)) return;
      const id = session.status().sessionId;
      if (state.handover?.phase === "prepared" && id !== state.handover.from) {
        await this.startRecovery(key, state);
        try {
          if (!session.seedHandover) throw new MaintenanceError("seed", "failed");
          await maintenanceStep("seed", () => session.seedHandover!(state.handover!.text));
          state.handover.to = id;
          if (state.handover.archiveId) await maintenanceStep("archive-link", () => this.archives.link(key, state.handover!.archiveId!, id));
          state.handover.phase = "switched";
          this.finishHandover(state, id);
          state.completionNotice = this.handoverNotice(key, state.handover);
          this.recordNotice(key, state, state.completionNotice);
          if (state.noticeTarget) state.completionNotice = undefined;
          state.sessionId = id;
          await this.save(key, state);
        } catch (err) {
          const error = maintenanceError("seed", err);
          this.recordRecoveryFailure(key, state, error);
          this.finishAdmission(state, "failed");
          state.failure = { stage: error.stage, code: error.code, phase: "before", turn: state.turns, action: "handover" };
          state.lastError = error.message;
          await this.save(key, state);
          return;
        }
      } else if (state.sessionId !== id && state.handover?.phase !== "prepared" && !state.continuationPreparationRequired) {
        // First owner binding is not a replacement; preserve explicitly admitted intent.
        if (state.sessionId !== undefined || !state.admission || state.admission.execution !== "pending") {
          this.finishAdmission(state, "superseded");
          state.pending = undefined;
          state.continuationPreparationRequired = undefined;
        }
        if (state.sessionId !== undefined) { state.turns = 0; state.lastMaintenance = 0; }
        state.epochSessionId = id;
        state.handoverAfterFailure = undefined;
        state.handover = undefined;
        state.recoveryRetry = undefined;
        state.pressureSinceCompaction = false;
        state.lastCompact = undefined;
        state.lastHandover = undefined;
        state.assessmentFailures = undefined;
        state.unknownUsageNotified = false;
        state.sessionId = id;
        await this.save(key, state);
      }
    });
    const state = await this.status(key); const policy = this.policy();
    const status = session.status(), percent = status.contextBudgetPercent ?? status.contextPercent;
    if (!policy.enabled || !this.compressibleLocalHistory(status) || state.turns % policy.checkEveryTurns !== 0) return "";
    if (percent === undefined || !Number.isFinite(percent)) return "Context usage is unknown; no percentage was inferred. Assess useful boundaries explicitly with plugin_context_maintenance.";
    if (percent < policy.assessPercent) return "";
    return `${status.contextBudgetPercent !== undefined ? "Estimated local working-budget pressure (not provider-reported usage)" : "Context usage"} is ${Math.round(percent)}%. Assess whether compaction is useful at this task boundary. If needed request plugin_context_maintenance with what to preserve and how to resume. Continue normally if continuity is more important. ${preserve}`;
  }
  /** Checker prerequisite uses the same durable request, archive and runtime lifecycle.
   * Unlike optional threshold maintenance, failure must hold the working prompt.
   * Disabled automatic policy never becomes permission for an implicit manual request.
   */
  async prepareContinuation(key: string, session: RuntimeSession, rotate: (handover: ContextRecord["handover"]) => Promise<RuntimeSession>, action: "compact" | "handover", preserveText: string, resume: string, target?: Address, operationId?: string): Promise<void> {
    const policy = this.policy();
    if (!["compact", "handover"].includes(action)) throw new MaintenanceError("assessment", "failed");
    const existing = await this.status(key);
    if (operationId && existing.recovery?.id === operationId && existing.recovery.state === "applied") return;
    if (this.recoveryHold(existing)) return;
    if (existing.continuationPreparationRequired && existing.pending) {
      await this.beforeTurn(key, session, rotate, target, resume);
      return;
    }
    await this.serial(this.file(key), async () => {
      const state = await this.load(key);
      if (state.pending || state.handover?.phase === "prepared") throw new MaintenanceError("assessment", "failed");
      if (preserveText.length + resume.length > 16000) throw new MaintenanceError("assessment", "failed");
      state.sessionId = session.status().sessionId;
      state.pending = { action, preserve: preserveText, resume };
      state.recovery = { id: operationId ?? randomUUID(), state: "ready", failedAttempts: 0, epochFailures: 0, sameErrorFailures: 0 };
      state.continuationPreparationRequired = true;
      state.failure = undefined;
      if (!policy.enabled || (action === "handover" && !policy.autoHandover)) {
        state.recovery.state = "blocked";
        state.recovery.reason = "policy";
        state.recovery.noticeState = "blocked:policy";
        if (target) state.noticeTarget = target;
        this.recordNotice(key, state, `⚠️ Erforderliche Kontextwartung durch Richtlinie blockiert. Vorgang: ${state.recovery.id}.`);
      }
      await this.save(key, state);
    });
    await this.boundary(key, session, rotate, target, action === "compact" ? "after" : "before", resume, false);
  }
  async beforeTurn(key: string, session: RuntimeSession, rotate: (handover: ContextRecord["handover"]) => Promise<RuntimeSession>, target?: Address, incomingText = ""): Promise<string | undefined> {
    const state = await this.status(key);
    if (this.recoveryHold(state)) return;
    if (state.continuationPreparationRequired && state.pending) {
      const policy = this.policy();
      if (state.admission?.execution !== "pending" && (!policy.enabled || (state.pending.action === "handover" && !policy.autoHandover))) {
        await this.serial(this.file(key), async () => {
          const current = await this.load(key);
          const op = this.recoveryOperation(current);
          op.state = "blocked";
          op.reason = "policy";
          await this.save(key, current);
        });
        return;
      }
      return this.boundary(key, session, rotate, target, state.pending.action === "compact" ? "after" : "before", incomingText, false);
    }
    return this.boundary(key, session, rotate, target, "before", incomingText);
  }
  async boundary(key: string, session: RuntimeSession, rotate: (handover: ContextRecord["handover"]) => Promise<RuntimeSession>, target?: Address, phase: "before" | "after" = "after", incomingText = "", advanceTurn = true): Promise<string | undefined> {
    return this.serial(this.file(key), async () => {
      const policy = this.policy();
      const state = await this.load(key);
      if (this.recoveryHold(state)) return;
      if (!policy.enabled && !state.pending) return;
      if (target) state.noticeTarget = target;
      const nativeStatus = session.status(), id = nativeStatus.sessionId;
      const nativeFailure = nativeStatus.nativeCompactionFailure;
      const receipt = nativeFailure && `${id}:${nativeFailure.receiptId}`;
      if (receipt && state.nativeCompactionFailureReceipt !== receipt && (!state.pending || state.pending.action === "compact") &&
          state.handover?.phase !== "prepared" && policy.enabled && policy.autoHandover) {
        // SDK threshold compaction happens inside a working turn, outside our
        // explicit compact() path. At this settled boundary it can safely use
        // the existing archive-backed fallback, never replay the working turn.
        state.failure = { stage: "compact", code: "failed", phase: "after", turn: state.turns, action: "compact" };
        state.handoverAfterFailure = undefined;
        if (this.planFailureHandover(state)) {
          state.nativeCompactionFailureReceipt = receipt;
          await this.save(key, state);
          phase = "before"; // safe settled boundary; no extra overflowing prompt
          advanceTurn = false;
        }
      }
      if (state.completionNotice) {
        const notice = state.completionNotice;
        state.completionNotice = undefined;
        this.recordNotice(key, state, notice);
        await this.save(key, state);
        return state.noticeTarget ? undefined : notice;
      }
      // Recover prepared transitions before considering a new maintenance action.
      if (state.handover?.phase === "prepared" && phase === "before") {
        await this.startRecovery(key, state);
        try {
        if (id === state.handover.from) {
          const digest = createHash("sha256").update(JSON.stringify(session.archiveEntries?.() ?? [])).digest("hex");
          if (state.handover.sourceDigest !== digest) {
            const refreshed = await this.prepareArchive(key, session, `${preserve}\nRefresh intervening turns. Previous checkpoint: ${state.handover.text}`, false, state.handoverAfterFailure, !!state.handoverAfterFailure && !!state.nativeCompactionFailureReceipt?.startsWith(`${id}:`));
            Object.assign(state.handover, refreshed);
            await this.save(key, state);
          }
          session = await maintenanceStep("rotation", () => rotate(state.handover));
        }
        else {
          if (!session.seedHandover) throw new Error("Runtime cannot recover handover");
          await maintenanceStep("seed", () => session.seedHandover!(state.handover!.text));
        }
        state.handover.to = session.status().sessionId;
        if (state.handover.archiveId) await maintenanceStep("archive-link", () => this.archives.link(key, state.handover!.archiveId!, state.handover!.to!));
        state.handover.phase = "switched";
        state.sessionId = state.handover.to;
        this.finishHandover(state, state.handover.to!);
        const notice = this.handoverNotice(key, state.handover);
        this.recordNotice(key, state, notice);
        await this.save(key, state);
        return state.noticeTarget ? undefined : notice;
        } catch (err) {
          const error = maintenanceError("summary", err);
          this.recordRecoveryFailure(key, state, error);
          this.finishAdmission(state, "failed");
          state.failure = { stage: error.stage, code: error.code, phase, turn: state.turns, action: "handover" };
          state.lastError = error.message;
          await this.save(key, state);
          return; // Scheduler consumes structured recoveryStatus.
        }
      }
      if (state.handover?.phase === "prepared") return;
      if (state.sessionId && state.sessionId !== id && !state.continuationPreparationRequired) {
        this.finishAdmission(state, "superseded");
        state.pending = undefined;
        state.continuationPreparationRequired = undefined;
        state.pressureSinceCompaction = false;
        state.lastCompact = undefined;
        state.lastHandover = undefined;
        state.assessmentFailures = undefined;
        state.unknownUsageNotified = false;
      }
      state.sessionId = id;
      if (phase === "after" && advanceTurn) state.turns++;
      const request = state.pending;
      const status = session.status(), usage = status.contextBudgetPercent ?? status.contextPercent;
      const percent = usage !== undefined && Number.isFinite(usage) ? usage : undefined;
      // Independent cooldowns: compaction cannot continually postpone handover.
      const last = phase === "before" ? state.lastHandover : state.lastCompact;
      const due = state.turns - (last ?? -1000) >= policy.cooldownTurns;
      const retryDue = state.continuationPreparationRequired || !state.failure || state.turns - state.lastMaintenance >= policy.cooldownTurns;
      const matchingRequest = request && retryDue && (phase === "before" ? request.action === "handover" : request.action === "compact");
      const pressure = percent !== undefined && percent >= (phase === "before" ? policy.assessPercent : policy.compactPercent);
      const failedAt = state.assessmentFailures?.[phase];
      const assessmentDue = failedAt === undefined || state.turns - failedAt >= policy.cooldownTurns;
      // A final-input admission failure cannot be fixed by another ordinary turn.
      // At critical byte pressure, use the existing archive-linked handover
      // without asking an already-overflowed conversation to approve it.
      const critical = phase === "before" && !request && policy.enabled && policy.autoHandover &&
        status.contextBudgetPercent !== undefined && status.contextBudgetPercent >= 90 && this.compressibleLocalHistory(status);
      const eligible = !critical && !request && due && assessmentDue && policy.enabled && this.compressibleLocalHistory(status) && percent !== undefined &&
        (phase === "before" || policy.compactionOwner !== "agent") &&
        (phase === "before" ? policy.autoHandover && (pressure || state.pressureSinceCompaction === true) : pressure);
      let decision = percent === undefined ? "usage-unknown" : !this.compressibleLocalHistory(status) ? "irreducible-base-small-history" : !due ? "cooldown" : !assessmentDue ? "assessment-backoff" : "below-threshold";
      let automatic = critical;
      if (critical) decision = "critical-budget-handover";
      if (eligible) {
        const recent = (session.archiveEntries?.() ?? []).slice(-8).map(e => `${e.role}: ${e.text}`).join("\n").slice(-16000);
        let action: Awaited<ReturnType<BoundaryAssessment>> = "unknown";
        state.assessmentDiagnostic = undefined;
        try { if (this.assess) action = await this.modelStep(key, signal => this.assess!({ signal, phase, incoming: incomingText.slice(0, 8000), recent, percent, pressureSinceCompaction: state.pressureSinceCompaction === true })); }
        catch (err) {
          const error = maintenanceError("assessment", err);
          state.assessmentDiagnostic = { stage: "assessment", code: error.code, phase, turn: state.turns };
        }
        if (action === "unknown" && !state.assessmentDiagnostic) state.assessmentDiagnostic = { stage: "assessment", code: "unknown", phase, turn: state.turns };
        if (action !== "unknown") state.assessmentDiagnostic = undefined;
        state.assessmentFailures ??= {};
        if (action === "unknown") state.assessmentFailures[phase] = state.turns;
        else delete state.assessmentFailures[phase];
        decision = `assessment-${action}`;
        automatic = action === (phase === "before" ? "handover" : "compact");
      }
      state.observation = { phase, usage: percent === undefined ? "unknown" : "known", basis: status.contextBudgetPercent !== undefined ? "working-estimate" : "provider-context", percent, decision, turn: state.turns };
      if (phase === "before") state.beforeObservation = state.observation;
      let diagnostic: string | undefined;
      if (policy.enabled && percent === undefined && !state.unknownUsageNotified) {
        diagnostic = "ℹ️ Kontextauslastung derzeit unbekannt; automatische Schwellenentscheidung ausgesetzt. Es wurde kein Prozentwert geschätzt.";
        this.recordNotice(key, state, diagnostic);
        state.unknownUsageNotified = true;
      }
      // PI usage becomes temporarily unknown after every compaction. A known
      // response must not re-arm the chat notice; only a new runtime session does.
      if (!matchingRequest && !automatic) { await this.save(key, state); return state.noticeTarget ? undefined : diagnostic; }
      state.lastMaintenance = state.turns;
      if (phase === "before") state.lastHandover = state.turns;
      else state.lastCompact = state.turns;
      state.pending ??= { action: phase === "before" ? "handover" : "compact", preserve, resume: "continue pending work" };
      const independentHandover = phase === "before" && (!!this.handoverSummary || !!state.handoverAfterFailure);
      if (independentHandover) {
        // Summary generation only reads evidence. A crash here must not become
        // an uncertain runtime-effect hold on the next process start.
        this.recoveryOperation(state);
        await this.save(key, state);
      } else await this.startRecovery(key, state);
      let notice: string;
      try {
        const instructions = `${preserve}\nPreserve additionally: ${request?.preserve ?? "current task state"}\nResume: ${request?.resume ?? "continue with the next queued operator request"}`;
        const handover = phase === "before";
        if (handover) {
          // Tool-free summary, or an archive-backed checkpoint if unavailable.
          const prepared = await this.prepareArchive(key, session, instructions, true, critical || state.handoverAfterFailure, !!state.handoverAfterFailure && !!state.nativeCompactionFailureReceipt?.startsWith(`${id}:`));
          state.handover = { phase: "prepared", from: id, ...prepared };
          await this.save(key, state);
          if (independentHandover) await this.startRecovery(key, state); // reserve rotation, not summarization
          const next = await maintenanceStep("rotation", () => rotate(state.handover));
          state.handover.to = next.status().sessionId;
          state.sessionId = next.status().sessionId;
          state.pressureSinceCompaction = false;
          await maintenanceStep("archive-link", () => this.archives.link(key, prepared.archiveId, state.sessionId!));
          state.handover.phase = "switched";
          this.finishHandover(state, state.sessionId!);
          notice = this.handoverNotice(key, state.handover);
        } else {
          await maintenanceStep("compact", () => this.modelStep(key, signal => session.compact(instructions, signal)));
          state.pressureSinceCompaction = true;
          notice = message(this.noticeLanguage(key), "context.compacted");
        }
        state.lastError = undefined;
        this.finishRecovery(state);
        state.failure = undefined;
        this.finishAdmission(state, "applied");
        state.pending = undefined;
        state.continuationPreparationRequired = undefined;
      } catch (err) {
        const error = maintenanceError(phase === "before" ? "summary" : "compact", err);
        // Optional maintenance can still yield to foreground; this is not a
        // mandatory preparation fence, nor a failed recovery attempt.
        if (error.code === "cancelled" && !state.continuationPreparationRequired && state.handover?.phase !== "prepared") {
          if (state.recovery) { state.recovery.state = "ready"; state.recovery.inFlight = undefined; }
          state.recoveryRetry = undefined;
          state.failure = { stage: error.stage, code: error.code, phase, turn: state.turns, action: phase === "before" ? "handover" : "compact" };
          await this.save(key, state);
          return;
        }
        if (error.code !== "cancelled") this.finishAdmission(state, "failed");
        state.failure = { stage: error.stage, code: error.code, phase, turn: state.turns, action: phase === "before" ? "handover" : "compact" };
        state.lastError = error.message;
        state.continuationPreparationRequired = true;
        state.pending ??= { action: phase === "before" ? "handover" : "compact", preserve, resume: "continue pending work" };
        const canHandover = policy.enabled && policy.autoHandover && !state.handoverAfterFailure &&
          error.code !== "cancelled" && (phase === "after" && ["compact", "save"].includes(error.stage) || phase === "before" && error.stage === "summary");
        const diagnostic = this.recordRecoveryFailure(key, state, error, canHandover);
        if (this.planFailureHandover(state)) {
          this.recordNotice(key, state, "🔄 Komprimierung fehlgeschlagen; Kontext und Arbeit werden durch ein Handover in eine frische Sitzung übernommen.");
        }
        await this.save(key, state);
        return diagnostic;
      }
      this.recordNotice(key, state, notice);
      await this.save(key, state);
      return state.noticeTarget ? undefined : notice;
    });
  }
}
