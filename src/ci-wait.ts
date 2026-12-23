import { createHash } from 'node:crypto';
import type { Execution } from './execution.js';

export interface CiWait { server: string; repo: string; run: number; sha: string; url: string; key: string }
const pending = new Set(['waiting','running','queued','pending']);
const terminal = new Set(['success','failure','cancelled','canceled','skipped','error']);

/** A narrative or a URL alone never schedules a call. Require an actual scoped
 * Forgejo tool observation, and a matching run in the final wait statement. */
export function ciWait(row: Readonly<Execution>, now = Date.now()): CiWait | undefined {
  if (row.status !== 'paused' || row.strategy !== 'sequential' || !row.plannedRoute || row.fixedRead || row.graph ||
      row.diagnosticCode !== 'assessment-waiting' || row.assessmentHold?.state !== 'waiting' ||
      row.assessmentHold.cause === 'ownership' || row.parentStopped || row.ownershipHold || row.question ||
      row.token || row.intent || !row.settledEffect || row.recoveryReason || row.recoveryGrant || row.workerRetry ||
      row.assessmentRetryAt || row.recoveryEnrollment !== 'current' || !row.lastWorkerReportAt ||
      now - row.lastWorkerReportAt > 86400000 || (row.dependency?.expiresAt ?? Infinity) <= now ||
      row.decisions?.some(d=>d.state==='pending') || !row.parent.startsWith('plugin:workspaces:')) return;
  try {
    const state = JSON.parse(row.checkpoint!), a = state.assessment;
    if (!a || a.index !== state.outcomes.length || a.index !== row.assessmentHold.step || a.effectsUnknown ||
        a.reopenedReviewOnly || a.receipt?.result !== 'waiting' || a.receipt.owner || a.reply !== row.settledEffect.result ||
        a.session !== row.recoverySession || a.decisionRevision !== (row.decisions?.at(-1)?.revision ?? 0)) return;
    const last = a.reply.trim().split('\n').at(-1);
    const match = /^STEP-STATUS:\s*(?:progress|blocked):.*?\bCI(?:[- ](?:run|lauf))?\s*#(\d+)\b/i.exec(last);
    if (!match) return;
    const run = Number(match[1]);
    if (!Number.isSafeInteger(run) || run < 1) return;
    for (const e of [...a.evidence].reverse()) {
      const tool = /^mcp__forgejo_([a-z0-9]+)__ci_runs$/.exec(e.name);
      if (!tool || e.error) continue;
      const {repo} = JSON.parse(e.call);
      if (typeof repo !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(repo) || repo.includes('..')) return;
      // Host evidence is clipped at 600 bytes. Decode only complete fields of
      // the leading observed record; never evaluate or follow its URL.
      const head = String(e.result).replaceAll('\\"','"').match(/"items":\s*\[\s*\{([^{}]{1,550})/)?.[1];
      if (!head) continue;
      const sha = /"commit_sha":\s*"([a-f0-9]{40})"/.exec(head)?.[1];
      const url = /"html_url":\s*"(https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+)"/.exec(head)?.[1];
      if (!sha || !url || new URL(url).pathname !== `/${repo}/actions/runs/${run}`) continue;
      if (!pending.has(/"status":\s*"(\w+)"/.exec(head)?.[1] ?? '')) return;
      const key = 'ci-monitor:' + createHash('sha256').update(url+'@'+sha).digest('hex');
      if (row.decisions?.some(d=>d.requestId===key)) return;
      return {server:'forgejo-'+tool[1],repo,run,sha,url,key};
    }
  } catch { /* malformed or incomplete evidence is not a subscription */ }
}

export function ciResult(wait: CiWait, response: unknown): string | undefined {
  const items = (response as {items?: Array<Record<string,unknown>>})?.items;
  if (!Array.isArray(items)) return;
  const status = items.find(i=>i.html_url===wait.url && i.index_in_repo===wait.run && i.commit_sha===wait.sha)?.status;
  if (typeof status !== 'string' || !terminal.has(status)) return;
  return `Host observation: ${wait.repo} CI #${wait.run} for ${wait.sha}: ${status}. Reconcile against current state within the original mandate. No new permission, completion or replay approval.`;
}
