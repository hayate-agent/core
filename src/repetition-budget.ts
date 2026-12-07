import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** Versioned independently of queue depth. Missing legacy evidence is not a reset. */
export interface RepetitionBudget {
  version: 1;
  repetitions: number;
  attempts: number;
  evidence: string[];
  /** v2: tool receipts prove observation, not advancement of the deliverable. */
  progressPolicy?: 2;
}
export function repetitions(task: { depth: number; repetition?: RepetitionBudget }): number {
  const budget = task.repetition;
  if (!budget) return task.depth;
  if (budget.version !== 1 || !Number.isSafeInteger(budget.repetitions) || budget.repetitions < 0 ||
      !Number.isSafeInteger(budget.attempts) || budget.attempts < 0 || !Array.isArray(budget.evidence) ||
      budget.evidence.length > 256 || budget.evidence.some(value => typeof value !== 'string')) return 20;
  // Older runtimes reset on every different tool result (timestamps, status
  // reads, test duration). Recover the *known* receipt-only tail on load instead
  // of granting twenty more turns to a loop after an upgrade/restart.
  if (budget.progressPolicy === undefined) {
    let receiptOnly = 0;
    for (let i = budget.evidence.length - 1; i >= 0 && budget.evidence[i]!.startsWith('tool:'); i--) receiptOnly++;
    // A real milestone/tree change and its receipt may share the same turn.
    // Do not charge that first receipt again; old history has no turn boundaries.
    const charge = receiptOnly < budget.evidence.length ? Math.max(0, receiptOnly - 1) : receiptOnly;
    return Math.max(budget.repetitions, charge);
  }
  if (budget.progressPolicy !== 2) return 20;
  return budget.repetitions;
}
export function accountRepetition(task: { depth: number; repetition?: RepetitionBudget }, before?: string, after?: string,
  assessed?: { fingerprint?: string; advanced?: boolean; normal?: boolean; receipt?: string }, completedDependency = false, alreadyCharged = false): void {
  const prior = repetitions(task);
  // Only an authenticated newly completed child plus an independently novel
  // milestone can reconcile a stagnant parent. Ordinary calls cannot reopen it.
  const recover = completedDependency && prior === 20 && task.repetition?.progressPolicy === 2 &&
    task.repetition.repetitions === 20;
  // A productive wait turn paid before its first effect. Its settlement must
  // still credit verified advancement, including when that charge reached 20.
  // Only the live host-owned charged turn can use this path; no timer reset.
  const charged = alreadyCharged && task.repetition?.progressPolicy === 2 && prior > 0 && prior <= 20;
  if (prior >= 20 && !recover && !charged) return; // malformed/exhausted state cannot self-reopen
  const budget = task.repetition ??= { version: 1, repetitions: task.depth, attempts: 0, evidence: [] };
  budget.progressPolicy = 2;
  budget.repetitions = prior;
  if (!charged) budget.attempts++;
  // An independent continue is permission, not progress. Tool-free analysis
  // needs an explicit novel milestone just like any other repeated work; the
  // absence of tools must never disable the stagnation budget.
  const receipt = assessed?.receipt ? `tool:${assessed.receipt}` : undefined;
  // This is a recent replay window, not a lifetime work allowance. Determine
  // novelty before eviction so an A/B cycle cannot evict itself in this turn.
  const novel = !!before && !!after && before !== after && !budget.evidence.includes(after);
  const milestone = assessed?.advanced && typeof assessed.fingerprint === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9 ._:/-]{0,199}$/.test(assessed.fingerprint)
    ? `assessment:${createHash('sha256').update(assessed.fingerprint).digest('hex')}` : undefined;
  const semanticNovel = !!milestone && !budget.evidence.includes(milestone);
  if (recover && !charged && !semanticNovel) return;
  if (before && !budget.evidence.includes(before)) budget.evidence.push(before);
  if (novel) budget.evidence.push(after!);
  if (semanticNovel) budget.evidence.push(milestone!);
  // Observation noise must not evict real progress history. Preserve legacy
  // receipts for migration/audit, but v2 never needs new ones for credit.
  if (receipt && !budget.evidence.includes(receipt)) {
    const oldReceipt = budget.evidence.findIndex(value => value.startsWith('tool:'));
    if (oldReceipt >= 0) budget.evidence.splice(oldReceipt, 1);
    budget.evidence.push(receipt);
  }
  budget.evidence = budget.evidence.slice(-256);
  // A receipt can contain new output without any useful work: repeated reads,
  // polling or changing test timings are not progress. Only host-observed tree
  // advancement or an independently assessed novel milestone grants credit.
  budget.repetitions = novel || semanticNovel ? 0 : budget.repetitions + (charged ? 0 : 1);
}

/** Host reads tracked working-tree bytes, never tool arguments, prose or result text.
 * Fail closed outside Git. Untracked files and metadata-only commits are not evidence.
 */
export async function workingTreeEvidence(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)('git', ['ls-files', '-z', '--cached'], { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (!stdout) return;
    const hash = createHash('sha256');
    for (const file of [...new Set(stdout.split('\0').filter(Boolean))].sort()) {
      hash.update(JSON.stringify(file));
      try { const bytes = await readFile(path.join(cwd, file)); hash.update(String(bytes.length)); hash.update(bytes); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; hash.update('deleted'); }
    }
    return hash.digest('hex');
  } catch { return; }
}
