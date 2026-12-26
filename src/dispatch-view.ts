import { ciWaits } from './ci-wait.js';
import { rolloutConflict } from './worker-continuity.js';
import { createHash } from 'node:crypto';
import type { Execution } from './execution.js';

// Display only: bind the host plan receipt to its original channel input.
// A requestId prefix, similar text or the current chat focus is insufficient.
export function isChatPlanDispatch(row: Execution): boolean {
  const d = row.dependency;
  if (!row.plannedRoute || !row.requestId?.startsWith('plan:') || !d?.taskId?.startsWith('turn:') ||
      !Array.isArray(d.anchor?.inputIds) || row.fixedRead || (row.graph && row.graph.group !== row.id)) return false;
  return d.anchor.inputIds.some(id =>
    typeof id === 'string' && !!id &&
    row.requestId === 'plan:' + createHash('sha256').update(id).digest('hex') &&
    d.taskId === 'turn:' + createHash('sha256').update(JSON.stringify([row.parent, id])).digest('hex'));
}

function planAssignment(row: Execution): DispatchView['planAssignment'] {
  if (!isChatPlanDispatch(row)) return;
  const assignment = { scope: 'submitted-plan' as const };
  if (!row.checkpoint || row.graph || row.strategy !== 'sequential') return assignment;
  try {
    const s = JSON.parse(row.checkpoint);
    if (s?.v === 1 && !s.swarm && Array.isArray(s.plan) && s.plan.length &&
        Array.isArray(s.outcomes) && s.outcomes.length <= s.plan.length) {
      // Internal plan slots are NOT chat todos; one slot can cover many todos.
      return { ...assignment, windowSteps: s.plan.length, settledSlots: s.outcomes.length,
        ...(s.correction?.index === s.outcomes.length && Number.isSafeInteger(s.correction.rounds) && s.correction.rounds > 0
          ? { correctionRound: s.correction.rounds } : {}) };
    }
  } catch { /* Never infer progress from unreadable checkpoints. */ }
  return assignment;
}

// Host state only. No exception/worker text, paths, prompts, checkpoint contents or inferred activity times.
export interface DispatchView {
  currentPlan?: import('./activity.js').DispatchPlanView;
  phase:
    | 'executing'
    | 'checking'
    | 'held'
    | 'waiting'
    | 'retry'
    | 'paused'
    | 'blocked'
    | 'cancelled'
    | 'verified'
    | 'expired'
    | 'stopped'
    | 'unresolved';
  reason?: import('./execution.js').AdmissionReason;
  automaticResume?: false;
  planningRetry?: NonNullable<Execution['planningRetry']>;
  workerStarted?: false;
  assessmentStep?: number;
  assessmentStepId?: number;
  acceptedSteps?: number[];
  history?: ReturnType<import('./execution.js').ExecutionStore['historySummary']>;
  routingChanged?: boolean;
  decisionRef?: string;
  decisionState?: 'pending'|'applied';
  plannedRevision?:number;
  steeringRevision?:number;
  holdCause?: import('./worker-continuity.js').HoldCause;
  causeStep?: number;
  lastWorkerReportAt?: number;
  lastMilestoneAt?: number;
  stalledTool?: string;
  previousReportHistorical?: true;
  nextAt?: number;
  hostRead?: true;
  planAssignment?: { scope: 'submitted-plan'; windowSteps?: number; settledSlots?: number; correctionRound?: number };
}
export function dispatchView(
  task: Execution,
  rows: readonly Execution[],
  open: (row: Execution) => boolean,
  now: number,
  reason?: import('./execution.js').AdmissionReason,
): DispatchView | undefined {
  // Parent ownership is transient. Do not mask a persistent hold or imply
  // that ending the parent turn will enqueue a paused execution.
  if (reason === 'parent_active' && (task.status === 'paused' || task.status === 'blocked'))
    reason = task.intent ? 'effects_unknown' : undefined;
  const seen = new Set<string>();
  let row = task;
  const assignment = planAssignment(task);
  let revisions:Pick<DispatchView,'plannedRevision'|'steeringRevision'|'decisionState'>={};
  if(task.plannedRoute && !task.graph && task.checkpoint && task.decisions?.length) try {
    const state=JSON.parse(task.checkpoint);
    if(state.v===1 && !state.swarm && Array.isArray(state.plan)) {
      const plannedRevision=state.plannedRevision ?? 0, steeringRevision=task.decisions.at(-1)?.revision ?? task.decisions.length;
      if(Number.isSafeInteger(plannedRevision)) revisions={plannedRevision,steeringRevision,
        decisionState:plannedRevision<steeringRevision || task.decisions.some(d=>d.state==='pending')?'pending':'applied'};
    }
  } catch { /* malformed checkpoints never imply successful planning */ }
  const view = (phase: DispatchView['phase'], nextAt?: number): DispatchView => ({
    phase,
    ...(assignment ? { planAssignment: assignment } : {}),
    ...(row.planningRetry && !row.intent && !row.checkpoint && !row.lastWorkerReportAt && !row.settledEffect &&
      { planningRetry: structuredClone(row.planningRetry), workerStarted: false as const }),
    ...revisions,
    ...(row.lastWorkerReportAt !== undefined && { lastWorkerReportAt: row.lastWorkerReportAt }),
    ...(row.lastMilestoneAt !== undefined && { lastMilestoneAt: row.lastMilestoneAt }),
    ...(reason && reason !== 'dependency' && reason !== 'not_ready' && reason !== 'claimed' ? {reason} : {}),
    ...(task.fixedRead ? { hostRead: true as const } : {}),
    ...(row !== task && row.graph && phase !== 'unresolved' ? { causeStep: row.graph.index + 1 } : {}),
    ...(nextAt !== undefined && Number.isSafeInteger(nextAt) && nextAt > now ? { nextAt } : {}),
  });
  for (;;) {
    if (reason === 'binding_uncertain' || reason === 'binding_revoked') return view('held');
    if (row.parentStopped || row.ownershipHold || !open(row)) return view('stopped');
    if (row.status === 'cancelled') return view('cancelled');
    if (row.dependency?.expiresAt !== undefined && row.dependency.expiresAt <= now) return view('expired');
    const graph = row.graph,
      id = graph?.waitingOn;
    if (!graph || !id || row.status !== 'blocked') break;
    if (seen.has(id) || seen.size >= 6 || !graph.after.includes(id)) return view('unresolved');
    seen.add(id);
    const prior = rows.find((item) => item.id === id && item.parent === task.parent);
    const a = task.dependency,
      b = prior?.dependency;
    if (
      !prior?.graph ||
      prior.graph.group !== graph.group ||
      prior.graph.index >= graph.index ||
      prior.graph.size !== graph.size ||
      !a?.taskId ||
      a.taskId !== b?.taskId ||
      a.taskRef?.id !== b.taskRef?.id ||
      a.taskRef?.generation !== b.taskRef?.generation
    )
      return view('unresolved');
    row = prior;
  }
  if (row.status === 'completed') {
    if (row !== task) return view('unresolved');
    if (row.strategy !== 'sequential' || !row.result?.trim() || !row.checkpoint) return;
    try {
      const state = JSON.parse(row.checkpoint);
      if (state?.v !== 1) return;
      // A settled swarm may contain gaps. Neither the result string nor
      // a completed transport is evidence that all members were accepted.
      if (state.swarm) {
        const { members, results } = state.swarm;
        if (!Array.isArray(members) || !members.length) return;
        return view(members.every((m) => results?.[m.id]?.verdict === 'completed') ? 'verified' : 'unresolved');
      }
      if (
        Array.isArray(state.plan) &&
        state.plan.length &&
        Array.isArray(state.outcomes) &&
        state.plan.length === state.outcomes.length &&
        !state.assessment &&
        !state.deferred?.length
      )
        return view('verified');
    } catch {
      /* No display evidence. */
    }
    return;
  }
  if (row === task && row.status === 'ready' && reason === 'dependency') return {...view('waiting'), reason};
  if (row === task && row.status === 'ready' && reason && !row.workerRetry && !row.assessmentRetryAt) return view('held');
  if (row.status === 'running' && (!row.token || reason === 'effects_unknown')) return view('unresolved');
  if (row.diagnosticCode === 'worker-stalled' && row.status === 'blocked')
    return { ...view('blocked'), stalledTool: row.stalledTool, previousReportHistorical: true };
  if (row.diagnosticCode === 'manual-pause') return view('paused');
  if(row.question?.retainedAssessment && row.question.answer===undefined && row.status==='paused')
    return {...view('held'),reason:'retained_assessment'};
  // A scoped decision can wake a retained assessment without erasing its
  // diagnostic history. Only a still-blocked execution is held by that stall.
  if (row.status === 'blocked' && row.diagnosticCode === 'assessment-stalled') return view('held');
  if (row.strategy === 'sequential' && !row.checkpoint && !row.intent && row.status === 'paused' &&
      row.diagnosticCode === 'assessment-blocked' && !row.question) return {...view('blocked'),automaticResume:false};
  if (row.assessmentHold && (row.status === 'paused' || row.status === 'blocked') && !row.workerRetry && !row.assessmentRetryAt)
  {
    if (ciWaits(row,now)) return view('waiting');
    const result:DispatchView={...view(row.assessmentHold.state),automaticResume:false,assessmentStep:row.assessmentHold.step+1,...(row.assessmentHold.cause && {holdCause:row.assessmentHold.cause})};
    // Routing preflight can fail before the strategy visits the retained step.
    // Its placeholder index must not displace a committed assessment.
    if(row===task && row.strategy==='sequential' && !row.graph && row.checkpoint)try {
      const s=JSON.parse(row.checkpoint), i=s.outcomes?.length;
      if(s.v===1 && !s.swarm && Array.isArray(s.plan) && Array.isArray(s.outcomes) && s.assessment?.index===i && s.plan[i] &&
         s.outcomes.every((o:unknown)=>o && typeof o==='object') && (!s.stepIds || Array.isArray(s.stepIds)&&s.stepIds.length===s.plan.length&&s.stepIds.every(Number.isSafeInteger))) {
        result.assessmentStep=i+1+(s.planHistory?.completed??0);
        result.assessmentStepId=s.stepIds?.[i]??i;
        result.acceptedSteps=s.outcomes.flatMap((o:{omittedBy?:string},j:number)=>o.omittedBy?[]:[s.stepIds?.[j]??j]);
        if(!result.holdCause && row.diagnosticCode==='assessment-blocked' && rolloutConflict(row.input,s.plan[i].task,(row.decisions??[]).map(d=>d.text)))result.holdCause='ownership';
      }
    } catch { /* No inferred completion on malformed history. */ }
    return result;
  }
  if (row.assessmentHold && row.status !== 'running' && row.status !== 'ready') return view(row.assessmentHold.state, row.workerRetry?.nextAt);
  if (row.planningRetry && row.status === 'running') return view('checking');
  if (row.workerRetry || row.assessmentRetryAt) return view('retry', row.workerRetry?.nextAt ?? row.assessmentRetryAt);
  if (row.status === 'paused' && row.planningRetry) return { ...view('paused'), automaticResume: false };
  if (row.status === 'blocked' || row.status === 'paused') return view(row.status);
  if (row.status !== 'running') return;
  if (row.strategy === 'sequential' && !row.intent && !row.checkpoint && !row.lastWorkerReportAt) return view('checking');
  const active = view('executing');
  if (row.strategy === 'sequential' && row.checkpoint) {
    try {
      const s = JSON.parse(row.checkpoint);
      if (s?.correction?.previousReport) active.previousReportHistorical = true;
      if (
        s?.assessment &&
        Array.isArray(s.outcomes) &&
        s.assessment.index === s.outcomes.length &&
        typeof s.assessment.reply === 'string'
      )
        return { ...active, phase: 'checking' };
    } catch {
      /* No display evidence. */
    }
  }
  return active;
}
