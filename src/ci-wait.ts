import { createHash } from 'node:crypto';
import { Allow, parse } from 'partial-json';
import type { Execution } from './execution.js';

export interface CiWait { server: string; repo: string; run: number; sha: string; url: string; key: string }
const pending = new Set(['waiting','running','queued','pending']);
const terminal = new Set(['success','failure','cancelled','canceled','skipped','error']);

// The host retains only 600 characters. Unwrap clipped MCP text first,
// then allow open containers but NEVER a partial string in a run identity.
// A quoted run in a title is not a record.
function observedRuns(result: string): Record<string,unknown>[] {
  try {
    const envelope = parse(result, Allow.COLLECTION | Allow.STR);
    const text = envelope?.content?.[0]?.text;
    const data = parse(typeof text === 'string' ? text : result, Allow.COLLECTION);
    return Object.hasOwn(data,'items') && Array.isArray(data.items) ? data.items : [];
  } catch { return []; }
}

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
    if (!/^STEP-STATUS:\s*(?:progress|blocked):/i.test(last)) return;
    const matches = [...last.matchAll(/\b(?:CI(?:[- ](?:run|lauf))?|(?:delivery|workflow|actions|build|deployment)[- ](?:run|lauf))\s*#(\d+)\b/gi)];
    if (matches.length !== 1) return;
    const run = Number(matches[0]![1]);
    if (!Number.isSafeInteger(run) || run < 1) return;
    let wait: CiWait | undefined;
    for (const e of [...a.evidence].reverse()) {
      const tool = /^mcp__forgejo_([a-z0-9]+)__ci_runs$/.exec(e.name);
      if (!tool || e.error) continue;
      const {repo} = JSON.parse(e.call);
      if (typeof repo !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(repo) || repo.includes('..')) return;
      for (const item of observedRuns(e.result)) {
        if (item?.index_in_repo !== run) continue;
        if (!['commit_sha','html_url','index_in_repo','status'].every(k=>Object.hasOwn(item,k))) return;
        const {commit_sha:sha, html_url:url, status} = item;
        if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || typeof url !== 'string' ||
            !/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(url) ||
            new URL(url).pathname !== `/${repo}/actions/runs/${run}` || typeof status !== 'string' || !pending.has(status)) return;
        const server = 'forgejo-'+tool[1];
        const key = 'ci-monitor:' + createHash('sha256').update(url+'@'+sha).digest('hex');
        if (row.decisions?.some(d=>d.requestId===key) || (wait && (wait.key!==key || wait.server!==server))) return;
        wait = {server,repo,run,sha,url,key};
      }
    }
    return wait;
  } catch { /* malformed or incomplete evidence is not a subscription */ }
}

// Forgejo MCP lists newest first. Jump to the likely page instead of
// walking the backlog. Page numbers are hints, never evidence of a match.
export function ciPage(wait: CiWait, response: unknown, page: number): number | undefined {
  const items = (response as {items?: Array<{index_in_repo:number}>})?.items;
  if (!Array.isArray(items) || !items.length) return;
  const ids = items.map(i=>i?.index_in_repo);
  if (!ids.every((n,i)=>Number.isSafeInteger(n) && n>0 && (!i || n<ids[i-1]!)) || ids.includes(wait.run)) return;
  const offset = ids[0]! - wait.run;
  if (offset < 0 && page > 1) return page-1;
  if (ids.at(-1)! > wait.run && items.length === 10) return page+Math.max(1,Math.floor(offset/10));
}

export function ciResult(wait: CiWait, response: unknown): string | undefined {
  const items = (response as {items?: Array<Record<string,unknown>>})?.items;
  if (!Array.isArray(items)) return;
  const status = items.find(i=>i.html_url===wait.url && i.index_in_repo===wait.run && i.commit_sha===wait.sha)?.status;
  if (typeof status !== 'string' || !terminal.has(status)) return;
  return `Host observation: ${wait.repo} CI #${wait.run} for ${wait.sha}: ${status}. Reconcile against current state within the original mandate. No new permission, completion or replay approval.`;
}
