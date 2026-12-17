import type { Execution } from './execution.js';

// Read-only, host-owned projection. A conversation may contain unrelated input;
// only include rows whose immutable anchor names this exact delivery and no other.
export function assignmentState(parent: string, messageId: string, rows: readonly Execution[]) {
  if (!/^plugin:workspaces:[a-zA-Z0-9_-]{1,160}$/.test(parent) || !/^[a-f0-9-]{36}$/.test(messageId)) return;
  const input = `${parent}:${messageId}`;
  const matched = rows.filter(e => {
    const inputs = e.dependency?.anchor?.inputIds;
    return e.parent === parent && inputs?.length === 1 && inputs[0] === input;
  });
  if (!matched.length || matched.length > 64) return;
  const counts = {running:0,ready:0,paused:0,blocked:0,completed:0,cancelled:0};
  let questions = 0, held = 0, assessments = 0;
  for (const row of matched) {
    counts[row.status]++;
    if (row.question && row.question.answer === undefined && row.status === 'paused' && !row.parentStopped) questions++;
    if (row.ownershipHold || row.parentStopped || row.intent || row.diagnosticCode === 'manual-pause') held++;
    if (row.assessmentHold || row.diagnosticCode?.startsWith('assessment-')) assessments++;
  }
  // Even an entirely terminal snapshot cannot prove checkout ownership or
  // authorize a continuation. Never export worker text, credentials or control IDs.
  return {version:1 as const,counts,questions,held,assessments};
}
