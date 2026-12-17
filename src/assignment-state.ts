import type { AdmissionReason, Execution } from './execution.js';

export type Capability = 'verified'|'wrong_account'|'missing_right'|'wrong_connector'|'unknown';
export interface DirectReceipt {
  state: 'running'|'result'|'failed'|'interrupted'|'unavailable'|'stopped';
  effects: 'clear'|'unknown';
  recovered?: true;
  capability?: Capability;
}
export function deliveryKey(parent:string, messageId:string) {
  if (/^plugin:workspaces:[a-zA-Z0-9_-]{1,160}$/.test(parent) && /^[a-f0-9-]{36}$/.test(messageId)) return `${parent}:${messageId}`;
}

// Read-only, host-owned projection. A conversation may contain unrelated input;
// only include rows whose immutable anchor names this exact delivery and no other.
export function assignmentState(parent: string, messageId: string, rows: readonly Execution[],
    admission?: (row: Execution)=>AdmissionReason|undefined, version: 1|2 = 1, direct?: DirectReceipt) {
  const input = deliveryKey(parent,messageId);
  if (!input) return;
  // Mixed ancestry must never look like an empty dispatcher and permit a direct retry.
  if (version===2 && rows.some(e=>e.parent===parent && e.dependency?.anchor?.inputIds?.includes(input) && e.dependency.anchor.inputIds.length!==1)) return;
  const matched = rows.filter(e => {
    const inputs = e.dependency?.anchor?.inputIds;
    return e.parent === parent && inputs?.length === 1 && inputs[0] === input;
  });
  if ((!matched.length && !(version === 2 && direct)) || matched.length > 64) return;
  const counts = {running:0,ready:0,paused:0,blocked:0,completed:0,cancelled:0};
  const reasons = new Set<AdmissionReason>();
  let questions = 0, held = 0, assessments = 0, answered = 0;
  for (const row of matched) {
    const terminal = row.status === 'completed' || row.status === 'cancelled';
    const reason = terminal ? undefined : admission ? admission(row) : 'unavailable';
    const running = row.status === 'running' && row.token && reason === 'claimed';
    const ready = row.status === 'ready' && !reason;
    const question = row.question && row.question.answer === undefined && row.status === 'paused' && !row.parentStopped;
    if (question) questions++;
    if (row.question?.answer !== undefined) answered++;
    if (reason && reason !== 'claimed' && reason !== 'not_ready') reasons.add(reason);
    // Ordinary graph waiters do not conceal an eligible predecessor. Protected
    // admission failures still dominate the aggregate, even for an open question.
    if (!terminal && !running && !ready && !question && reason !== 'dependency' &&
        (row.status !== 'paused' || reason !== 'not_ready')) held++;
    counts[terminal || running || ready || row.status === 'paused' ? row.status : 'blocked']++;
    if (!terminal && (row.assessmentHold || row.diagnosticCode?.startsWith('assessment-'))) assessments++;
  }
  const base = {counts,questions,held,assessments};
  if (version === 1) return {version:1 as const,...base};
  return {version:2 as const,...base,reasons:[...reasons],answered,...(direct ? {direct} : {})};
}
