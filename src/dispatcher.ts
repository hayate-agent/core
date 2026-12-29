import { withMatrixOrigin } from './model-matrix.js';
import { trace as routeTrace } from './benchmark/route-trace.js';
import type { AdmissionReason } from './execution.js';
import {createHash} from 'node:crypto';
import {interactionPlan,scopedFollowThrough,type InteractionJudge,type DialogTurn} from './dispatch-dialog.js';
import {heldStepNotice} from './worker-continuity.js';
import {swarmRevisionRef} from './dispatcher-swarm.js';
import { isDeepStrictEqual } from 'node:util';
import { internalVerification, canReassessStall,pendingReviewStep,settledReviewStep } from './dispatcher-sequential.js';
import { recoveryBlock, type ExecutionRecoveryPolicy } from "./execution-recovery.js";
import { validateWorkerPin } from "./model-roles.js";
import { ciKey, ciWaits, ciResult, ciPage } from './ci-wait.js';
import { settledAssessmentHold, ExistingAssignmentError, PlanRevisionFailure, PlanningFailure, executionRecoveryHash, executionDecisionRevision, ExecutionClaimConflict, ExecutionDecisionConflict, ExecutionDeadlineExpired, ExecutionWorkerFailure, ExecutionAssessmentHold, ExecutionAssessmentStalled, type Execution, type ExecutionEvent, type ExecutionStore } from "./execution.js";
import { toolGuardDenialReason } from "./tool-guard-error.js";
import { PriorityScheduler, type TaskPriority } from "./task-priority.js";

export interface DispatchContext {
  readonly signal: AbortSignal;
  checkpoint(value: string, notice?: { key: string; text: string }, decisionRevision?: number, observation?: "report" | "milestone"): Promise<void>;
  archiveCompletedPlan?(segment: import("./execution.js").PlanHistorySegment, decisionRevision: number): Promise<import("./execution.js").PlanHistoryRef>;
  /** Release the slot until a persisted assessment retry is due. No worker replay. */
  deferAssessment?(nextAt: number): Promise<never>;
  workerSession?(key: string): Promise<void>;
  /** Yield a settled step to another ready execution without replaying work. */
  yieldStep?(): Promise<void>;
  /** Optional only for source compatibility with existing strategy test adapters. */
  status?(text: string): Promise<void>;
  planning?(model: string, thinking?: string): Promise<void>;
  /** Host observation only; does not change execution authority or ownership. */
  workerDiagnostic?(text: string): Promise<void>;
  /** Persists a question and suspends this execution; never returns normally. */
  question?(text: string, retainedAssessment?: boolean, swarm?: boolean,
    worker?: { intentKey: string; report: string }): Promise<never>;
  intent(key: string, replay: "safe" | "unsafe", route?: import("./model-roles.js").ModelPair, decisionRevision?: number): Promise<void>;
  settleIntent(key: string, result: string, checkpoint: string, decisionRevision?: number): Promise<void>;
  /** Authenticated parent data, not authority expansion or verdict override. */
  decisions?(): Promise<import("./execution.js").ExecutionDecision[]>;
  fenceDecisions?(revision: number): Promise<void>;
}
/** Trusted plugins supply policy; no model-generated field grants replay permission. */
export interface DispatcherStrategy {
  name: string;
  version: number;
  replaySafe: boolean;
  reconcile?: boolean;
  rebind?(task:Readonly<Execution>,authorize:()=>void,request?:{fingerprint:string;evidence:string}):Promise<import('./worker-rebind.js').Rebind>;
  /** Trusted strategy preparation, persisted before an opaque worker intent. */
  prepareWorker?(task: Readonly<Execution>): Promise<void>;
  refreshAssessment?: import("./execution-recovery.js").RecoveryStrategy["refreshAssessment"];
  /** Trusted strategy opt-in; true only at a retained assessment boundary safe to wake. */
  decisionBoundary?(task: Readonly<Execution>): boolean;
  execute(task: Readonly<Execution>, context: DispatchContext): Promise<string>;
}

/** Parent revocation belongs to persistence even when scheduling is disabled. */
export async function stopDispatcherParent(store: ExecutionStore, parent: string, dispatcher?: Dispatcher): Promise<void> {
  if (dispatcher) {
    await dispatcher.cancelParent(parent);
    await Promise.all(store.list(parent).map(task => dispatcher.drainRevokedExecution(task.id)));
  } else await store.cancelParent(parent);
}

/** Event-driven host scheduler. Number of durable tasks is independent of active
 * capacity. A paused worker retains its slot until it actually settles. */
export class Dispatcher {
  private active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private scheduling?: Promise<void>;
  private scheduleRequested = false;
  private drainingUpdate = false;
  /** Queue submissions durably, but do not claim new work before process replacement. */
  drainForUpdate(): void { this.drainingUpdate = true; }
  endUpdateDrain(): void {
    this.drainingUpdate = false;
    void this.kick().catch(this.report);
  }
  private readonly priorities = new PriorityScheduler();
  private delivering?: Promise<void>;
  private stopped = false;
  private initialized = false;
  private recovered = false;
  private submitting = 0;
  constructor(
    readonly store: ExecutionStore,
    private readonly strategy: DispatcherStrategy,
    private readonly capacity: number,
    private readonly deliver: (event: ExecutionEvent) => Promise<void>,
    private readonly report: (error: unknown) => void,
    private readonly checkpoint?: (parent: string) => Execution["dependency"],
    private readonly recoveryPolicy?: ExecutionRecoveryPolicy,
    private readonly admissionFenced: () => boolean = () => false,
    /** Trusted strategies that only continue existing tasks after a strategy switch; new work uses `strategy`. */
    retained: readonly DispatcherStrategy[] = [],
    private readonly parentEnabled: (parent: string) => boolean = () => true,
    private readonly parallelAdmission?: import("./parallel-admission.js").ParallelAdmission,
    /** Host-captured address of the parent's current turn; persisted so results return to the requesting room. */
    private readonly origin?: (parent: string) => Execution["origin"],
    /** Live parent metadata, never supplied by workers; undefined means normal. */
    private readonly parentPriority?: (task: Execution) => TaskPriority | undefined,
    /** Host-owned admission for immediate delegation from a plain conversation turn,
     * which itself owns no task. The host binds identity to the live turn; never a model selector. */
    private readonly delegationMandate?: (parent: string) => Promise<Execution["dependency"] | undefined>
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw Error("Invalid dispatcher capacity");
    for (const item of [strategy, ...retained])
      if (!item.name.trim() || !Number.isSafeInteger(item.version) || item.version < 1) throw Error("Invalid dispatcher strategy");
    for (const item of retained) if (item.name !== strategy.name) this.strategies.set(item.name, item);
    this.strategies.set(strategy.name, strategy);
  }
  private readonly strategies = new Map<string, DispatcherStrategy>();
  private strategyFor(task: Execution): DispatcherStrategy | undefined {
    const strategy = this.strategies.get(task.strategy);
    return strategy?.version === task.strategyVersion ? strategy : undefined;
  }
  admission(task: Execution, checkCapacity = true): AdmissionReason | undefined {
    const strategy = this.strategyFor(task);
    const reason = this.store.admission(task,strategy && {...strategy,strategy:strategy.name},this.recoveryPolicy,
      !checkCapacity || this.active.size < this.capacity);
    if (reason === 'claimed' && !this.active.has(task.id)) return 'effects_unknown';
    if (reason) return reason;
    if (!strategy || !this.ready || this.admissionFenced() || !this.parentEnabled(task.parent)) return 'unavailable';
    if (this.active.has(task.id)) return 'capacity';
  }
  dispatchViews(parent: string, ids: string[]) {
    return this.store.dispatchViews(parent, ids, row => {
      const reason = this.admission(row);
      // Display the actual hold without changing scheduler admission.
      return (reason === 'effects_unknown' || reason === 'parent_active') && canReassessStall(row)
        ? 'retained_assessment' : reason;
    });
  }
  private checkingCi = false;
  private nextCiCheck = 0;
  private readonly ciUnavailable = new Map<string, number>();
  /** False once the provider has been unreadable for ten minutes: supervision must
   * not stay silent behind a monitor that cannot observe anything. */
  monitorsCi(task: Readonly<Execution>): boolean {
    if (!this.ready || !ciWaits(task)) return false;
    const since = this.ciUnavailable.get(task.id);
    return since === undefined || Date.now() - since < 600000;
  }
  /** The retained report is the durable subscription. Read-only until an
   * exact run terminates; a compare-and-swap prevents racing manual control. */
  async checkCi(read: (server:string,repo:string,signal:AbortSignal,page:number)=>Promise<unknown>, enabled:()=>boolean) {
    if (this.checkingCi || !this.ready || this.admissionFenced() || !enabled() || Date.now() < this.nextCiCheck) return;
    this.nextCiCheck = Date.now()+60000;
    this.checkingCi = true;
    try {
      const visited = new Set<string>();
      for (;;) {
        if (!this.ready || this.admissionFenced() || !enabled()) break;
        const task = this.store.findExecution(row => !visited.has(row.id) && (!!ciWaits(row) ||
          row.status==='paused' && row.diagnosticCode==='assessment-waiting' && row.assessmentHold?.cause==='prerequisite' &&
          !row.question && !!row.lastWorkerReportAt && Date.now()-row.lastWorkerReportAt>=60000 &&
          Date.now()-row.lastWorkerReportAt<86400000 && /\bCI\b|\/actions\/runs\//i.test(row.settledEffect?.result??'')));
        if (!task) break;
        visited.add(task.id);
        const waits = ciWaits(task), strategy = this.strategyFor(task);
        const allowed = () => this.ready && enabled() && !this.admissionFenced() && this.parentEnabled(task.parent) &&
          !this.active.has(task.id) && this.store.executionTaskAllowed(task) && !!strategy?.decisionBoundary?.(task);
        if (!allowed()) continue;
        if (!waits) {
          // Incomplete provider observations (e.g. logs rather than ci_runs)
          // cannot certify a result. Let the independent judge request a
          // scoped evidence check once per report, not a new assignment.
          if (strategy?.refreshAssessment && await this.store.refreshTechnicalWait(task,strategy,this.recoveryPolicy)) await this.kick();
          continue;
        }
        try {
          const reports:string[]=[];
          for (const wait of waits) {
          const signal = AbortSignal.timeout(15000);
          const seen = new Set<number>();
          let page: number | undefined = 1, text: string | undefined;
          // One initial page, one jump, one correction for a moving list.
          while (page && !seen.has(page) && seen.size < 3 && !signal.aborted && allowed()) {
            seen.add(page);
            const result = await read(wait.server,wait.repo,signal,page);
            text = ciResult(wait,result);
            if (text) break;
            page = ciPage(wait,result,page);
          }
          if(text)reports.push(text);
          if(text && /: (failure|error|cancelled|canceled)\./.test(text))break;
          }
          this.ciUnavailable.delete(task.id);
          if(!reports.length || !allowed() || !ciWaits(task) || reports.length<waits.length && !reports.some(r=>/: (failure|error|cancelled|canceled)\./.test(r)))continue;
          const key=ciKey(waits);
          await this.store.recordDecision(task.parent,task.id,key,reports.join('\n'),row=>strategy!.decisionBoundary!(row),
            executionDecisionRevision(task.decisions),executionRecoveryHash(task));
          await this.kick();
        } catch {
          if (!this.ciUnavailable.has(task.id)) this.ciUnavailable.set(task.id, Date.now());
          this.report(Error('CI check unavailable or execution changed: '+task.id));
        }
      }
      for (const id of this.ciUnavailable.keys()) if (!visited.has(id)) this.ciUnavailable.delete(id);
    } finally { this.checkingCi=false; }
  }
  get ready(): boolean { return this.recovered && !this.stopped; }
  /** Instance-wide worker occupancy; scheduler/submission and Main have no worker slot. */
  get workers(): { capacity: number; active: number; queued: number } {
    return { capacity: this.capacity, active: this.active.size,
      queued: this.store.schedulingCandidates().filter(task => !this.admission(task)).length };
  }
  /** Only live ownership. Durable queued or held records can resume after activation. */
  get restartBusy(): boolean {
    return !!(this.submitting || this.active.size || this.scheduling || this.delivering);
  }
  /** Includes durable runnable tasks and claim/delivery windows, not just worker slots. */
  updateBlockers(): string[] {
    return this.restartBusy ||
      this.store.events().some(event => this.parentEnabled(event.parent)) || this.store.list().some(task => this.parentEnabled(task.parent) && (task.status === "ready" || task.status === "running"))
      ? ["dispatcher work"] : [];
  }
  /** Executing operations, not work awaiting its next durable claim.
   * Non-active running claims need reconciliation, never silent lock stealing. */
  maintenanceBlockers(): string[] {
    const blockers: string[] = [];
    if (this.submitting || this.scheduling) blockers.push("dispatcher claim/submission in flight");
    if (this.active.size) blockers.push(`dispatcher executing: ${[...this.active.keys()].join(", ")}`);
    if (this.delivering) blockers.push("dispatcher delivery in flight");
    for (const task of this.store.list()) {
      if (task.status === "running" && !this.active.has(task.id)) blockers.push(`dispatcher stale claim: ${task.id}`);
      // cancelParent durably revokes delivery and the claim. Its unsafe intent is
      // audit evidence, not runnable work. Never clear it or infer success.
      // Active workers still fence maintenance above, even after revocation.
      if (task.status === "cancelled" && task.parentStopped === true &&
          task.terminalAt !== undefined && task.token === undefined) continue;
      // The existing trusted decision boundary certifies an exact durable worker
      // report bound to this intent. Recovery may reassess it, never rerun effects.
      const settledReport = this.strategyFor(task)?.reconcile && this.strategyFor(task)?.decisionBoundary?.(task);
      if (task.intent && task.intent.replay === "unsafe" && task.intent.result === undefined && !settledReport)
        blockers.push(`dispatcher unresolved effect: ${task.id} (${task.intent.key})`);
    }
    return blockers;
  }
  /** Structural recovery is required before ingress replay; scheduling is not.
   * A live scheduling loop can keep requesting another pass while old workers
   * settle, so awaiting its quiescence must not hold unrelated restored input.
   */
  async start(options: { schedule?: boolean } = {}): Promise<void> {
    if (this.initialized) throw Error("Dispatcher already started");
    this.initialized = true;
    await this.store.recover(this.strategies, this.store.workerRecoveryLimit(), this.recoveryPolicy, task => this.parentEnabled(task.parent));
    // Repair legacy decisions stranded by the parent takeover fence. Only
    // the retained assessment may run; never clear the worker intent.
    for (const task of this.store.list()) {
      if(!task.decisions?.some(d=>d.state==='pending') || !this.parentEnabled(task.parent))continue;
      const eligible=(row:Readonly<Execution>)=>canReassessStall(row) ||
        settledAssessmentHold(row) && !row.question && row.recoveryEnrollment==='current' &&
        (row.diagnosticCode==='assessment-waiting' || !!row.graph && row.graph.group!==row.id);
      if(!eligible(task))continue;
      const strategy=this.strategyFor(task);
      if(strategy?.reconcile && strategy.decisionBoundary && !recoveryBlock(task,strategy,this.recoveryPolicy))
        await this.store.reconcilePendingDecision(task,row=>eligible(row)&&!!strategy.decisionBoundary?.(row));
    }
    this.recovered = true;
    if (options.schedule !== false) await this.kick();
  }
  /** Explicit conversation selection may release only its retained, non-active workers. */
  async activateParent(parent: string): Promise<void> {
    if (!this.ready || !this.parentEnabled(parent)) return;
    await this.store.recover(this.strategies, this.store.workerRecoveryLimit(), this.recoveryPolicy,
      task => task.parent === parent && !this.active.has(task.id));
    await this.kick();
  }
  /** Host-only scheduled submission; never expose mandate as a model tool argument. */
  async submitScheduled(parent: string, requestId: string, input: string, mandate: NonNullable<Execution["dependency"]>, pinned?: Execution["pinned"]): Promise<Execution> {
    if (!this.recovered || this.stopped || this.admissionFenced()) throw Error("Dispatcher unavailable");
    if (pinned !== undefined) validateWorkerPin(pinned);
    this.submitting++;
    try {
      const task = await this.store.submit(parent, requestId, input, this.strategy.name, this.strategy.version, mandate, pinned, this.origin?.(parent));
      routeTrace()?.mark('accepted',task.id);
      await this.kick();
      return task;
    } finally { this.submitting--; }
  }
  /** Versioned model-facing capability. Older hosts must fail closed, not ignore the assertion. */
  /** Host supplies the current turn identity; omission is never a context selector. */
  async submitCurrent(parent: string, requestId: string, input: string): Promise<Execution> {
    const mandate = this.checkpoint?.(parent);
    if (mandate?.taskId) return this.submitBound(parent, requestId, input, mandate.taskId);
    // A plain conversation turn owns no task. Main may still hand larger work to
    // workers: the host admits a delegation mandate bound to that live turn.
    if (!this.delegationMandate) throw Error("parent-mandate-missing: no active host task for delegation");
    if (!this.recovered || this.stopped || this.admissionFenced()) throw Error("Dispatcher unavailable");
    const delegated = await this.delegationMandate(parent);
    if (!delegated?.taskId) throw Error("parent-mandate-missing: no active host task for delegation");
    return this.submitBound(parent, requestId, input, delegated.taskId);
  }
  /** Trusted chat profile, not a model-facing submit option. */
  onExistingAssignment?: (parent:string,taskId:string,ownerId:string)=>void;
  /** The run is durably cancelled; its order may be finished as well. */
  onCancelled?: (parent: string, task: Execution) => Promise<void>;
  plannedRoute?: (parent: string) => Execution['plannedRoute'];
  submitBound(parent: string, requestId: string, input: string, expectedTaskId: string, fixedRead?: Execution['fixedRead']): Promise<Execution> {
    return this.submit(parent, requestId, input, expectedTaskId, fixedRead);
  }
  async submit(parent: string, requestId: string, input: string, expectedTaskId?: string, fixedRead?: Execution['fixedRead']): Promise<Execution> {
    if (!this.recovered || this.stopped || this.admissionFenced()) throw Error("Dispatcher unavailable");
    this.submitting++;
    try {
      const mandate = this.checkpoint?.(parent);
      // An assertion, never a selector: model input cannot switch host authority.
      if (expectedTaskId !== undefined && (!expectedTaskId || mandate?.taskId !== expectedTaskId))
        throw Error("execution-context-mismatch: delegation must match the active host task");
      if (mandate?.expiresAt !== undefined && mandate.expiresAt <= Date.now())
        throw Error("deadline-expired: delegation deadline has elapsed");
      const task = await this.store.submit(parent, requestId, input, this.strategy.name, this.strategy.version, mandate, undefined, this.origin?.(parent), fixedRead,
        fixedRead ? undefined : this.plannedRoute?.(parent)).catch(error=>{
          if(error instanceof ExistingAssignmentError && mandate)this.onExistingAssignment?.(parent,mandate.taskId,error.ownerId);
          throw error;
        });
      if (expectedTaskId !== undefined && task.dependency?.taskId !== expectedTaskId)
        throw Error("execution-context-mismatch: requestId already belongs to another task");
      routeTrace()?.mark('accepted',task.id);
      await this.kick();
      return task;
    } finally { this.submitting--; }
  }
  async cancelParent(parent: string): Promise<void> {
    // Revoke durably before signalling workers; an in-flight result delivery
    // is also rejected by the Harness execution-time authority check.
    await this.store.cancelParent(parent);
    for (const task of this.store.list(parent)) this.active.get(task.id)?.abort.abort();
    // A scoped stop must not wait for unrelated scheduling or event delivery.
    void this.kick().catch(this.report);
  }
  async cancelTask(parent: string, taskId: string, preexistingUnscoped: readonly string[] = []): Promise<void> {
    await this.store.cancelTask(parent, taskId, preexistingUnscoped);
    for (const task of this.store.list(parent))
      if (task.dependency?.taskId === taskId || task.ownershipHold) this.active.get(task.id)?.abort.abort();
    void this.kick().catch(this.report);
  }
  /** Ledger revocation was committed by the host bulk reconciliation. Notify
   * live owners without cloning/revoking that same ledger once per old task. */
  stopRevokedTasks(stops: readonly { parent: string; taskId: string }[]): void {
    const scopes = new Map<string, Set<string>>();
    for (const stop of stops) { const ids = scopes.get(stop.parent) ?? new Set<string>(); ids.add(stop.taskId); scopes.set(stop.parent, ids); }
    for (const task of this.store.list()) {
      const ids = scopes.get(task.parent);
      if (ids && (task.dependency?.taskId && ids.has(task.dependency.taskId) || task.ownershipHold)) this.active.get(task.id)?.abort.abort();
    }
    void this.kick().catch(this.report);
  }
  /** Also called by host retry ticks; no model calls are used to poll task status. */
  kick(): Promise<void> {
    if (this.stopped || !this.recovered || this.admissionFenced()) return Promise.resolve();
    if (this.drainingUpdate) return Promise.resolve();
    this.scheduleRequested = true;
    if (this.scheduling) return this.scheduling;
    this.scheduling = (async () => {
      do {
        this.scheduleRequested = false;
        await this.schedule();
      } while (this.scheduleRequested && !this.drainingUpdate && !this.stopped && !this.admissionFenced());
    })().finally(() => { this.scheduling = undefined; });
    return this.scheduling;
  }
  private async schedule(): Promise<void> {
    void this.flushEvents().catch(this.report);
    if (this.reviewRoute) for (const task of this.store.pendingReviewCandidates()) {
      try { await this.refreshPendingRoute(task); }
      catch (error) { this.report(error); } // a stale snapshot must not starve other owners
    }
    const rows = this.store.schedulingCandidates();
    const tasks: Execution[] = [];
    for (const task of rows) {
      if (this.active.has(task.id) || !this.parentEnabled(task.parent) || !this.strategyFor(task)) continue;
      const retry = task.diagnosticCode === 'worker-failed' || task.diagnosticCode === 'runtime-failure';
      const reason = this.admission(task,false);
      if (reason === 'expired' && (task.status === 'ready' || retry)) { await this.store.expireExecution(task.id); continue; }
      // A due retry must persist a changed policy hold and drop its timer, even
      // when policy already denies the claim. retryWorker checks the real intent
      // and policy; full admission is checked again before and inside claim.
      if (!reason || retry && !this.store.admission({...task,status:'ready',intent:undefined})) tasks.push(task);
    }
    while (tasks.length) {
      if (this.stopped || this.drainingUpdate || this.admissionFenced() || this.active.size >= this.capacity) break;
      let task = this.priorities.pick(tasks, task => task.id,
        task => this.parentPriority ? this.parentPriority(task) : task.dependency?.priority)!;
      tasks.splice(tasks.indexOf(task), 1);
      if (task.recoveryEnrollment === "held-legacy") continue;
      if ((task.diagnosticCode === 'worker-failed' || task.diagnosticCode === 'runtime-failure') &&
          (["blocked", "paused"].includes(task.status) || task.status === "ready" && task.workerRetry) &&
          !this.active.has(task.id) && this.parentEnabled(task.parent)) {
        if (task.workerRetry && !this.store.assessmentDue(task) &&
            !(task.dependency?.expiresAt !== undefined && task.dependency.expiresAt <= Date.now())) continue;
        const retained = this.strategyFor(task);
        if (retained) await this.store.retryWorker(task.id, retained, this.recoveryPolicy);
        task = this.store.findExecution(row => row.id === task.id)!;
        if (task.status !== "ready") continue; // internal pause remains durably timed
      }
      if (this.admission(task)) continue;
      const strategy = this.strategyFor(task);
      if (!strategy) continue;
      let claimed: Execution;
      try {
        claimed = await this.store.claim(task.id, {
          strategy: strategy.name, version: strategy.version, replaySafe: strategy.replaySafe, reconcile: strategy.reconcile,
        }, this.recoveryPolicy, () => !this.stopped && !this.drainingUpdate && !this.admissionFenced() && this.parentEnabled(task.parent) && this.active.size < this.capacity);
      } catch (error) {
        if (error instanceof ExecutionClaimConflict) continue;
        throw error;
      }
      // stop() can arrive while the durable claim is committing.
      if (this.stopped) return;
      const current = this.store.findExecution(item => item.id === claimed.id);
      if (current?.status !== "running" || current.token !== claimed.token) continue;
      if (this.drainingUpdate || this.admissionFenced() || !this.parentEnabled(claimed.parent) || !this.store.executionTaskAllowed(current)) {
        await this.store.releaseUnstartedClaim(claimed.id, claimed.token!, claimed.claimedRecoveryAction);
        continue;
      }
      const abort = new AbortController();
      const done = Promise.resolve().then(() => this.run(claimed, abort, strategy));
      this.active.set(task.id, { abort, done });
    }
  }
  private async run(task: Execution, abort: AbortController, strategy: DispatcherStrategy): Promise<void> {
    const token = task.token!;
    // A profile check can fail before decisions() runs. Existing receipts are
    // not new steering, but do not count as consumed for the commit fences.
    const claimedRevision = executionDecisionRevision(task.decisions);
    let decisionRevision = strategy.decisionBoundary ? 0 : undefined;
    const check = (): void => {
      const current = this.store.findExecution(item => item.id === task.id);
      if (abort.signal.aborted || current?.status !== "running" || current.token !== token || !this.store.executionTaskAllowed(current))
        throw new ExecutionClaimConflict("Dispatcher execution interrupted");
    };
    try {
      check();
      if (!this.parentEnabled(task.parent)) {
        await this.store.releaseUnstartedClaim(task.id, token, task.claimedRecoveryAction);
        return;
      }
      if (task.dependency?.expiresAt !== undefined && task.dependency.expiresAt <= Date.now())
        throw new ExecutionDeadlineExpired();
      routeTrace()?.mark('slot',task.id);
      if (task.restarts) routeTrace()?.mark('gap', task.id);
      const execute = () => withMatrixOrigin(task.parent, () => strategy.execute(task, {
        signal: abort.signal,
        planning: async (model, thinking) => {
          check();
          await this.store.report(task.id, token,
            'Planung angefordert: ' + model + (thinking ? ' · ' + thinking : '') + ' · noch kein Worker gestartet.', true);
          void this.flushEvents().catch(this.report);
        },
        status: async text => {
          check();
          await this.store.report(task.id, token, text);
          // Notification transport must not fail productive execution. The durable
          // event remains queued until a later delivery attempt succeeds.
          void this.flushEvents().catch(this.report);
        },
        workerDiagnostic: async text => {
          if (this.active.get(task.id)?.abort !== abort) return;
          await this.store.workerDiagnostic(task.id, token, text);
          void this.flushEvents().catch(this.report);
        },
        question: async (text, retainedAssessment, swarm, worker) => {
          check(); await this.store.ask(task.id, token, text, retainedAssessment, swarm, worker);
          void this.flushEvents().catch(this.report);
          throw new ExecutionClaimConflict("Execution waiting for answer");
        },
        deferAssessment: async nextAt => {
          routeTrace()?.mark('backoff',task.id);
          check(); await this.store.deferAssessment(task.id, token, nextAt, decisionRevision);
          throw new ExecutionClaimConflict("Assessment deferred");
        },
        yieldStep: async () => {
          check();
          if (!this.drainingUpdate && !this.admissionFenced() && !this.store.schedulingCandidates().some(other => other.id !== task.id && other.status === "ready" &&
              !this.admission(other,false))) return;
          await this.store.yieldStep(task.id, token);
          throw new ExecutionClaimConflict("Settled step yielded to queued work");
        },
        checkpoint: async (value, notice, revision, observation) => {
          check(); await this.store.checkpoint(task.id, token, value, notice, revision, observation);
          if (this.drainingUpdate || this.admissionFenced()) {
            const current = this.store.findExecution(item => item.id === task.id)!;
            if (!current.intent) await this.store.yieldStep(task.id, token);
            else if (strategy.reconcile && strategy.decisionBoundary?.(current))
              await this.store.parkAssessment(task.id, token, decisionRevision, row => !!strategy.decisionBoundary?.(row));
            else return; // Unknown outcome: retain ownership until actual settlement.
            throw new ExecutionClaimConflict("Maintenance checkpoint reached");
          }
        },
        archiveCompletedPlan: (segment, revision) => { check(); return this.store.archiveCompletedPlan(task.id, token, segment, revision); },
        workerSession: key => { check(); return this.store.workerSession(task.id, token, key); },
        decisions: async () => {
          check();
          const rows = await this.store.applyDecisions(task.id, token);
          decisionRevision = executionDecisionRevision(rows);
          return rows;
        },
        fenceDecisions: revision => this.store.fenceDecisions(task.id, token, revision),
        intent: async (key, replay, route, revision) => {
          check();
          await strategy.prepareWorker?.(task);
          check();
          return this.store.intent(task.id, token, key, replay, route, revision);
        },
        // Settlement alone is not a scheduling boundary: the strategy must first
        // apply its completion/blocked verdict. yieldStep then parks safe work.
        settleIntent: (key, result, checkpoint, revision) => { check(); return this.store.settleIntent(task.id, token, key, result, checkpoint, revision); },
      }));
      const result = await (this.parallelAdmission ? this.parallelAdmission.run(async () => {
        check();
        if (task.dependency?.expiresAt !== undefined && task.dependency.expiresAt <= Date.now())
          throw new ExecutionDeadlineExpired();
        return execute();
      }, abort.signal) : execute());
      check();
      await this.store.complete(task.id, token, result, decisionRevision);
    } catch (error) {
      const current = this.store.findExecution(row => row.id === task.id);
      if (error instanceof ExecutionDecisionConflict || (current?.status === "running" && current.token === token &&
          executionDecisionRevision(current.decisions) > Math.max(claimedRevision, decisionRevision ?? 0) &&
          strategy.decisionBoundary?.(current))) {
        await this.store.deferDecision(task.id, token).catch(this.report);
        return;
      }
      // Preserve partial state, but do not automatically spin on a failing plugin.
      if (!this.stopped && current?.status === "running") {
        await this.store.fail(task.id, token, error instanceof ExecutionDeadlineExpired || toolGuardDenialReason(error).startsWith("deadline_expired:")
          ? "deadline-expired" : error instanceof ExecutionAssessmentStalled ? "assessment-stalled"
          : error instanceof ExecutionWorkerFailure ? error.diagnosticCode : "runtime-failure",
          { strategy, policy: this.recoveryPolicy,
            ...(error instanceof PlanRevisionFailure ? {planRetryRevision:error.revision} : {}),
            ...(error instanceof PlanningFailure ? { planningRetry:error.route } : {}),
            ...(error instanceof ExecutionWorkerFailure ? { stalledTool: error.tool } : {}),
            ...(error instanceof ExecutionAssessmentHold ? { assessmentHold: { state: error.state, step: error.step, ...(error.hold && {cause:error.hold}) } } : {}) }).catch(this.report);
      }
      if (!abort.signal.aborted && !(error instanceof ExecutionClaimConflict)) this.report(error);
    } finally {
      this.active.delete(task.id);
      // Scheduling may still be filling other slots; recheck once that pass ends.
      const pending = this.scheduling;
      if (pending) void pending.then(() => this.kick()).catch(this.report);
      else void this.kick().catch(this.report);
    }
  }
  reviewRoute?: (task:Readonly<Execution>)=>Execution['plannedRoute'];
  /** Only the configured control roles may move automatically. Changing any
   * worker assignment, steering authority or policy still needs owner review. */
  private async refreshPendingRoute(task: Execution) {
    const resolve = (row: Readonly<Execution>) => {
      const step = pendingReviewStep(row), old = row.plannedRoute;
      if (!step || !old || !this.ready || this.active.has(row.id) || this.admissionFenced() ||
          !this.parentEnabled(row.parent) || this.store.parentTakeoverActive(row) ||
          this.store.admission({...row, status:'ready'}) || !this.strategyFor(row as Execution)?.decisionBoundary?.(row)) return;
      const live = this.reviewRoute?.(row);
      if (!live || !live.workers.includes(step.model) || !live.workers.includes(live.planner) ||
          [live.validator,live.simpleJudge,live.planner].includes(step.model) ||
          old.planner === live.planner && old.validator === live.validator && old.simpleJudge === live.simpleJudge) return;
      const policy = ({planner,validator,simpleJudge,workers,...rest}: typeof old) => rest;
      if (!isDeepStrictEqual(policy(old),policy(live)) ||
          !isDeepStrictEqual([...new Set(old.workers.filter(m => m !== old.planner))].sort(),
            [...new Set(live.workers.filter(m => m !== live.planner && m !== old.planner))].sort()) ||
          Object.values(old.roleModels ?? {}).some(m => !live.workers.includes(m))) return;
      return {...step,binding:live};
    };
    const change = resolve(task);
    if (!change) return;
    const hash = executionRecoveryHash(task);
    const fingerprint = createHash('sha256').update(hash).update(JSON.stringify(change.binding)).digest('hex');
    await this.store.migrateReview(task.parent,task.id,'auto-review:'+fingerprint,fingerprint,hash,row => {
      const current = resolve(row);
      if (!current || !isDeepStrictEqual(current.binding,change.binding)) throw Error('Review route changed during admission');
      return current;
    });
  }
  async migrateReview(task:Execution,request?:{requestId:string;fingerprint:string}) {
    const prior=request && task.reviewMigrations?.find(m=>m.requestId===request.requestId);
    if(prior){if(prior.fingerprint!==request!.fingerprint)throw Error('Migration identity conflict');return {recorded:true,replayed:true};}
    const expected=executionRecoveryHash(task);
    const resolve=(row:Readonly<Execution>)=>{
      const step=settledReviewStep(row), old=row.plannedRoute, live=this.reviewRoute?.(row);
      if(!step||!old||!live||!this.ready||this.active.has(row.id)||this.admissionFenced()||!this.parentEnabled(row.parent)||!this.store.executionTaskAllowed(row)||this.store.parentTakeoverActive(row)||
         !this.strategyFor(row as Execution)?.decisionBoundary?.(row)||old.main!==live.main||old.decisions!==live.decisions||old.classifierBinding!==live.classifierBinding||old.classifier!==live.classifier||
         live.roleModels?.[step.role]!==step.model||!live.workers.includes(step.model)||live.validator===step.model&&!live.matrix?.alternateReviewer||JSON.stringify(old)===JSON.stringify(live))throw Error('Review migration unavailable');
      const fingerprint=createHash('sha256').update(expected).update(JSON.stringify(live)).digest('hex');
      if(request && request.fingerprint!==fingerprint)throw Error('Stale migration');
      return {...step,binding:live,fingerprint};
    };
    const change=resolve(task);
    if(!request)return {fingerprint:change.fingerprint,step:change.index+1,worker:change.model,previous:task.plannedRoute,proposed:change.binding};
    await this.store.migrateReview(task.parent,task.id,request.requestId,request.fingerprint,expected,resolve);
    await this.kick();
    return {recorded:true,step:change.index+1,status:this.store.findExecution(row=>row.id===task.id,task.parent)?.status};
  }
  async rebindWorker(task:Execution, request?:{requestId:string;fingerprint:string;evidence:string}) {
    if(request && task.rebind?.requestId===request.requestId){
      if(task.rebind.fingerprint!==request.fingerprint||task.rebind.evidence!==request.evidence)throw Error('Recovery identity conflict');
      return {id:task.id,recorded:true,replayed:true};
    }
    const hash=executionRecoveryHash(task),strategy=this.strategyFor(task);
    if(!strategy?.rebind || !strategy.reconcile || task.status!=='blocked'||task.diagnosticCode!=='assessment-blocked'||task.token||task.parentStopped||task.ownershipHold||task.recoveryEnrollment==='held-legacy'||task.question||task.recoveryGrant||task.rebind) throw Error('Ineligible recovery');
    const authorize=()=>{
      const current=this.store.findExecution(row=>row.id===task.id,task.parent);
      if(!current||executionRecoveryHash(current)!==hash||this.active.has(task.id)||this.stopped||this.admissionFenced()||!this.parentEnabled(task.parent)||!this.store.executionTaskAllowed(task)||this.store.parentTakeoverActive(task)||this.store.admission(task)==='technical_blocker'||
        task.dependency?.expiresAt!==undefined&&task.dependency.expiresAt<=Date.now()||recoveryBlock(task,strategy,this.recoveryPolicy))throw Error('Stale or held recovery');
    };
    authorize();const change=await strategy.rebind(task,authorize,request);authorize();
    if(!request)return {id:task.id,fingerprint:change.fingerprint,from:task.intent?.route,to:change.worker};
    await this.store.continueReconciled(task.parent,task.id,request.requestId,hash,request.evidence,request.fingerprint,authorize,false,change);
    await this.kick();return {id:task.id,recorded:true,to:change.worker,effectReplayGranted:false};
  }
  async continueReconciled(parent: string, id: string, requestId: string, executionHash: string, evidence: string, fingerprint: string, resumePaused = false): Promise<void> {
    if (this.active.has(id) || !this.parentEnabled(parent) || this.admissionFenced()) throw Error("Execution owner or host remains active/fenced");
    await this.store.continueReconciled(parent, id, requestId, executionHash, evidence, fingerprint, task => {
      if (this.active.has(id) || !this.parentEnabled(parent) || this.admissionFenced() || this.stopped) throw Error("Execution owner or host remains active/fenced");
      const strategy = this.strategyFor(task as Execution);
      if (!strategy?.reconcile || task.intent && (!task.recoverySession || !task.recoverySession.startsWith(`dispatch:${task.id}:`))) throw Error("Retained strategy/session cannot reconcile; no retry granted");
      const reason = recoveryBlock(task as Execution, strategy, this.recoveryPolicy);
      if (reason) throw Error("Host recovery policy still blocks continuation");
    }, resumePaused);
    await this.kick();
  }
  async resolve(parent: string, id: string, actor: string, action: "continue" | "retry", evidence: string): Promise<void> {
    const task = this.store.list(parent).find(task => task.id === id);
    if (!task) throw Error("Unknown execution in this conversation");
    if (action === "continue" && task.intent && !this.strategyFor(task)?.reconcile) throw Error("Strategy has no reconciliation support; choose explicit retry or cancel");
    await this.store.resolve(parent, id, actor, action, evidence);
    await this.kick();
  }
  async consolidateDecisions(parent: string, id: string, requestId: string, text: string, replaces: readonly string[], followUp?: import("./execution.js").ExecutionFollowUp, expectedRevision?: number): Promise<import("./execution.js").ExecutionDecision> {
    const task = this.store.list(parent).find(item => item.id === id);
    if (!task) throw Error("Execution not in this conversation");
    const strategy = this.strategyFor(task);
    if (!strategy?.decisionBoundary) throw Error("Strategy has no retained assessment decision boundary");
    const receipt = await this.store.consolidateDecisions(parent, id, requestId, text, replaces, current => strategy.decisionBoundary!(current), followUp, expectedRevision);
    await this.kick(); return receipt;
  }
  decisionRef(task:Execution):string|undefined {
    if(!this.ready || this.stopped || this.admissionFenced() || !this.parentEnabled(task.parent) || this.active.has(task.id) ||
       !this.store.executionTaskAllowed(task) || task.dependency?.expiresAt!==undefined && task.dependency.expiresAt<=Date.now() ||
       !settledReviewStep(task,true) || !this.strategyFor(task)?.decisionBoundary?.(task))return;
    const view=this.dispatchViews(task.parent,[task.id])[task.id];
    return (view?.holdCause==='ownership'||view?.holdCause==='prerequisite') && view.automaticResume===false ? executionRecoveryHash(task) : undefined;
  }
  /** Workspace-only projection of real unanswered questions, independent of
   * transient worker history. Bind every answer to its exact question episode. */
  pendingQuestions(parent:string) {
    if (!parent.startsWith('plugin:workspaces:') || !this.ready || this.admissionFenced() || !this.parentEnabled(parent)) return [];
    return this.store.list(parent).flatMap(task=>{
      const q=task.question;
      // A retained assessment is addressed to Main, never to the operator.
      if(q?.retainedAssessment)return [];
      if (!q && task.status==='paused' && task.assessmentHold?.cause==='prerequisite' && !ciWaits(task)) {
        const ref=this.decisionRef(task), notice=heldStepNotice(task);
        // A technical wait is status, not a request for operator input.
        if(ref && notice?.access) return [{id:task.id,ref,title:task.input.replace(/\s+/g,' ').slice(0,160),revision:'Schritt '+notice.number,
          text:'Der Worker meldet fehlenden Schreibzugriff'+(notice.repository?' auf '+notice.repository:'')+'. Welchen bereits freigegebenen Zugangsweg soll er prüfen, oder wurde der Zugriff inzwischen eingerichtet? Bitte keine Zugangsdaten in den Chat schreiben.'}];
      }
      if (!q || q.answer!==undefined || task.status!=='paused' || task.token || task.parentStopped || task.ownershipHold ||
          task.diagnosticCode==='manual-pause' || task.recoveryEnrollment!=='current' || this.active.has(task.id) ||
          task.intent && !q.retainedAssessment || !this.store.executionTaskAllowed(task) ||
          (task.dependency?.expiresAt ?? Infinity)<=Date.now()) return [];
      const revision=q.swarm ? swarmRevisionRef(task.checkpoint) : undefined;
      if(q.swarm && !revision || q.worker && !task.dependency?.taskRef)return [];
      const ref=createHash('sha256').update(JSON.stringify(['question',parent,task.id,q.id,revision])).digest('hex');
      return [{id:task.id,ref,title:task.input.replace(/\s+/g,' ').slice(0,160),text:q.text,revision}];
    }).slice(0,32);
  }
  async prepareInteraction(parent:string,id:string,ref:string,text:string,mode:string,judge?:InteractionJudge,history?:DialogTurn[]){
    const resolve=()=>{
      const task=this.store.findExecution(row=>row.id===id,parent);
      if(!task || !parent.startsWith('plugin:workspaces:'))throw Error('Unknown assignment');
      const pending=this.pendingQuestions(parent).find(q=>q.id===id && q.ref===ref);
      if(!pending && this.decisionRef(task)!==ref)throw Error('Question changed');
      return {task,question:pending?.text ?? 'Who owns the next step?'};
    };
    const {task,question}=resolve();
    const plan=await withMatrixOrigin(parent,()=>interactionPlan(task,question,text,mode,this.store,judge,history));
    resolve();
    return plan;
  }
  async reviewPendingQuestions(judge:import('./correction-scope.js').ScopeJudge){
    for(const task of this.store.list()){
      const q=task.question;
      if(task.strategy!=='sequential' || !q?.worker || !this.pendingQuestions(task.parent).some(p=>p.id===task.id))continue;
      const strategy=this.strategyFor(task);
      if(strategy?.reconcile && await withMatrixOrigin(task.parent,()=>internalVerification(q.text,task,judge,undefined,task.settledEffect?.result)) &&
         await this.store.reviewBoundDiscussion(task,{kind:'internal'},strategy,this.recoveryPolicy))await this.kick();
    }
  }
  async reviewDiscussion(parent:string,id:string,ref:string,body:string){
    const task=this.store.findExecution(row=>row.id===id,parent);
    if(!task || !scopedFollowThrough(task,body) || !this.pendingQuestions(parent).some(q=>q.id===id&&q.ref===ref))return false;
    const strategy=this.strategyFor(task);
    if(!strategy?.reconcile || !await this.store.reviewBoundDiscussion(task,{kind:'discussion',body},strategy,this.recoveryPolicy))return false;
    await this.kick();return true;
  }
  async answerDecision(parent:string,id:string,ref:string,text:string) {
    if(!/^[a-f0-9]{64}$/.test(ref)||!text.trim()||Buffer.byteLength(text)>4000)throw Error('Invalid decision');
    const task=this.store.findExecution(row=>row.id===id,parent);
    if(!task)throw Error('Unknown assignment');
    if(task.question?.answer!==undefined && task.question.answer===text && !task.question.swarm &&
       createHash('sha256').update(JSON.stringify(['question',parent,task.id,task.question.id,undefined])).digest('hex')===ref)
      return {state:'applied' as const};
    if(task.question && task.question.answer===undefined){
      const pending=this.pendingQuestions(parent).find(q=>q.id===id && q.ref===ref);
      if(!pending)throw Error('Question no longer current');
      await this.store.answer(parent,id,task.question.id,text,true,pending.revision,task.question.worker?task.dependency?.taskRef:undefined);
      await this.kick();
      return {state:'applied' as const};
    }
    const requestId='chat-answer:'+ref;
    const prior=task.decisions?.find(d=>d.requestId===requestId);
    if(prior){if(prior.text!==text)throw Error('Answer already recorded');return {state:prior.state};}
    if(this.decisionRef(task)!==ref)throw Error('Decision no longer current');
    const receipt=await this.store.recordDecision(parent,id,requestId,text,current=>this.strategyFor(task)!.decisionBoundary!(current),executionDecisionRevision(task.decisions),ref);
    await this.kick();return {state:receipt.state};
  }
  async decide(parent: string, id: string, requestId: string, text: string, expectedRevision?: number): Promise<import("./execution.js").ExecutionDecision> {
    if (/^(dispatch|subagent):/.test(parent)) throw Error("Nested worker decisions are disabled");
    const task = this.store.list(parent).find(row => row.id === id);
    if (!task) throw Error("Unknown execution in this conversation");
    const strategy = this.strategyFor(task);
    if (!strategy?.decisionBoundary) throw Error("Strategy does not support parent decisions");
    const receipt = await this.store.recordDecision(parent, id, requestId, text, current => strategy.decisionBoundary!(current), expectedRevision);
    await this.kick();
    return receipt;
  }
  async reopenContradictoryCompletion(parent: string, id: string, requestId: string, text: string, checkpointHash: string, expectedRevision: number): Promise<Execution> {
    const task = await this.store.reopenContradictoryCompletion(parent, id, requestId, text, checkpointHash, expectedRevision);
    await this.kick(); return task;
  }
  async answer(parent: string, id: string, questionId: string, text: string): Promise<void> {
    await this.store.answer(parent, id, questionId, text);
    await this.kick();
  }
  /** Authenticated operator decision on a pending swarm proposal. */
  /** `revision` is the proposal reference the operator saw (`v1`, `v2`, …): an answer to a
   * superseded proposal is refused, never applied to the current one. */
  async answerSwarm(parent: string, id: string, revision: string, text: string): Promise<void> {
    if (/^(dispatch|subagent):/.test(parent)) throw Error("Swarm decisions belong to the operator conversation");
    const task = this.store.list(parent).find(row => row.id === id);
    if (!task?.question?.swarm || task.question.answer !== undefined) throw Error("No pending swarm proposal for this execution");
    // Revision, hold, authority and deadline are re-checked inside the store mutation.
    await this.store.answer(parent, id, task.question.id, text, true, revision);
    await this.kick();
  }
  async resumePlanning(task: Execution) {
    const strategy = this.strategyFor(task);
    if (!strategy || !this.ready || this.drainingUpdate || this.admissionFenced() ||
        this.active.has(task.id) || !this.parentEnabled(task.parent)) throw Error('Planner unavailable');
    await this.store.resumePlanning(task, strategy, this.recoveryPolicy, this.plannedRoute?.(task.parent));
    await this.kick();
  }
  async control(parent: string, id: string, action: "pause" | "resume" | "cancel", expectedHash?:string): Promise<void> {
    if (!this.store.list(parent).some(task => task.id === id)) throw Error("Unknown execution in this conversation");
    if (expectedHash === undefined) await this.store.control(id, action);
    else await this.store.control(id, action, expectedHash);
    if (action !== "resume") {
      this.active.get(id)?.abort.abort();
      for (const row of this.store.list(parent)) if (row.graph && !row.token) this.active.get(row.id)?.abort.abort();
    }
    const cancelled = action === "cancel" ? this.store.findExecution(task => task.id === id, parent) : undefined;
    if (cancelled?.status === "cancelled") await this.onCancelled?.(parent, cancelled).catch(this.report);
    await this.kick();
  }
  /** Host fence: durable cancellation alone does not mean execution has drained. */
  async waitForExecution(id: string): Promise<void> {
    await this.scheduling;
    await this.active.get(id)?.done;
  }
  /** Exact stopped scope only: never wait on another parent's scheduling. */
  async drainRevokedExecution(id: string): Promise<void> {
    const task = this.store.findExecution(task => task.id === id);
    if (!task || task.status !== "cancelled" && !task.parentStopped)
      throw Error("Scoped drain requires durable execution revocation");
    // Late claims recheck live ownership before publishing/executing a worker.
    await this.active.get(id)?.done;
  }
  flushEvents(): Promise<void> {
    if (this.delivering) return this.delivering;
    if (this.admissionFenced()) return Promise.resolve();
    this.delivering = (async () => {
      while (!this.stopped) {
        const events = this.store.events().filter(event => this.parentEnabled(event.parent) &&
          !this.store.findExecution(task => task.id === event.executionId, event.parent)?.ownershipHold);
        if (!events.length) return;
        for (const event of events) {
          if (this.stopped || this.admissionFenced()) return;
          if (!this.parentEnabled(event.parent)) continue;
          // Receiver must durably deduplicate by event.id before acknowledging.
          // Failures leave the event pending and reject; never spin on failure.
          await this.deliver(event);
          if(event.type==='result') routeTrace()?.mark('handoff',event.executionId);
          await this.store.ack(event.id);
        }
        // Commits during delivery must not depend on another external tick.
      }
    })().finally(() => { this.delivering = undefined; });
    return this.delivering;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    for (const worker of this.active.values()) worker.abort.abort();
    await this.scheduling;
    await Promise.allSettled([...this.active.values()].map(worker => worker.done));
    await this.delivering?.catch(this.report);
  }
}
