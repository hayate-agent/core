import type { Execution } from './execution.js';

// Host state only. No exception/worker text, paths, prompts, checkpoint contents or inferred activity times.
export interface DispatchView {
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
  causeStep?: number;
  lastWorkerReportAt?: number;
  lastMilestoneAt?: number;
  stalledTool?: string;
  previousReportHistorical?: true;
  nextAt?: number;
  hostRead?: true;
}
export function dispatchView(
  task: Execution,
  rows: readonly Execution[],
  open: (row: Execution) => boolean,
  now: number,
  reason?: import('./execution.js').AdmissionReason,
): DispatchView | undefined {
  const seen = new Set<string>();
  let row = task;
  const view = (phase: DispatchView['phase'], nextAt?: number): DispatchView => ({
    phase,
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
  if (row.diagnosticCode === 'assessment-stalled') return view('held');
  if (row.assessmentHold) return view(row.assessmentHold.state, row.workerRetry?.nextAt);
  if (row.workerRetry || row.assessmentRetryAt) return view('retry', row.workerRetry?.nextAt ?? row.assessmentRetryAt);
  if (row.status === 'blocked' || row.status === 'paused') return view(row.status);
  if (row.status !== 'running') return;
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
