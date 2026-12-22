import { createHash } from 'node:crypto';
import type { TurnEvent } from './types.js';
import type { ProgressAnswers } from './builtin-plugins/typesafe-api-plugin.js';

export interface SupervisionPolicy { calls: number; seconds: number; similar: number; timeoutMs: number }
type Trigger = 'calls' | 'elapsed' | 'similar' | 'compaction' | 'recovery';
type Decision = 'advance' | 'investigate' | 'uncertain' | 'redirect' | 'reassess';
export interface ProgressReceipt {
  step: string; at: number; trigger: Trigger; decision: Decision; calls: number; errors: number;
  similar: number; repeatedResults: number; writes: number; streak: number; samples: string[];
  answers?: ProgressAnswers;
  planner?: 'verify' | 'implement' | 'handoff' | 'uncertain';
}
export interface Supervision {
  policy: SupervisionPolicy;
  assess(state: string, signal: AbortSignal): Promise<ProgressAnswers | undefined>;
  confidence: number;
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0,24);
const sensitive = /authorization\s*[=:]|bearer\s+\S+|(?:api[_-]?key|password|secret|token)\s*[=:]\s*\S+|-----BEGIN [^-]*PRIVATE KEY-----/i;
const redirect = 'Progress checkpoint, not a new mandate. Compare the current step with its required evidence. Avoid repeating inspections without a changed premise. If ready, perform the smallest authorized, verifiable next action. Otherwise isolate the exact missing fact and test only that. No new permissions or replay of effects.';
const reassess = 'Repeated lack of progress. Reassess the approach against the original step. Report concrete findings, completed or uncertain effects, the remaining gap and a different feasible next action to the parent via plugin_dispatch_progress. If genuinely blocked, report the actual dependency under the existing step contract. Do not retry unchanged work, invent a blocker or claim completion.';

// Only bounded action classes and digest comparisons leave the worker. Never send
// arbitrary command lines, file contents, secrets, environment or tool results.
function family(name: string, detail = '') {
  if (name !== 'bash') return ['read','write','edit','grep','find','ls','plugin_dispatch_progress'].includes(name) ? name : 'other';
  if (/\bdocker\s+(run|inspect|exec|images|history)\b/i.test(detail)) return 'container inspection or execution';
  if (/\b(jar|unzip|javap)\b/.test(detail)) return 'archive inspection';
  if (/\b(grep|rg|find|ls|cat|head|tail|sed)\b/.test(detail)) return 'search or inspection';
  if (/\b(test|pytest|check|lint|build)\b/.test(detail)) return 'build or test';
  return 'shell';
}
export function decideProgress(answers: ProgressAnswers | undefined, floor: number, previous: number): Decision {
  const value = (key: string) => {
    const answer = answers?.[key];
    return answer && answer.confidence >= floor ? answer.choice : 'unknown';
  };
  const outcome = value('outcome_v1'), approach = value('approach_v1'), capable = value('capability_v1');
  if (outcome === 'yes') return 'advance';
  if (outcome === 'no' && approach === 'no') return previous || capable === 'no' ? 'reassess' : 'redirect';
  if (approach === 'yes' && capable === 'yes') return 'investigate';
  return 'uncertain';
}

/** A check runs only between requests. Time is a sampling trigger, never a task deadline. */
export class WorkerSupervision {
  private opened = new Map<string,string>();
  private samples: string[] = [];
  private kinds: string[] = [];
  private calls = 0;
  private errors = 0;
  private writes = 0;
  private repeated = 0;
  private run = 0;
  private peak = 0;
  private since: number;
  private special?: Trigger;
  private checking = false;
  private previous?: ProgressReceipt;
  constructor(private readonly config: Supervision, private readonly step: string,
    private readonly goal: string, private readonly evidence: string,
    previous: ProgressReceipt | undefined, recovery: boolean,
    private readonly record: (receipt: ProgressReceipt) => Promise<void>,
    private readonly now = Date.now,
    private readonly reassessPlan?: (state:string, signal:AbortSignal) => Promise<ProgressReceipt['planner']>) {
    this.since = now();
    this.previous = previous?.step === step ? previous : undefined;
    if (recovery) this.special = 'recovery';
  }
  observe(event: TurnEvent) {
    if (event.type === 'compaction' && event.state === 'completed') this.special = 'compaction';
    if (event.type !== 'tool' || event.parentToolCallId) return;
    const key = event.callId ?? event.name;
    if (event.phase === 'start') { this.opened.set(key, family(event.name, event.detail)); return; }
    const kind = this.opened.get(key);
    if (!kind) return;
    this.opened.delete(key);
    this.calls++;
    if (event.error) this.errors++;
    else if (kind === 'write' || kind === 'edit') this.writes++;
    const hash = event.fingerprint ?? (event.evidence ? digest(event.evidence) : undefined);
    if (hash && (this.samples.includes(hash) || this.previous?.samples.includes(hash))) this.repeated++;
    if (hash) this.samples = [...this.samples.slice(-11),hash];
    this.run = kind === this.kinds.at(-1) && kind !== 'other' && kind !== 'shell' ? this.run+1 : 1;
    this.peak = Math.max(this.peak,this.run);
    this.kinds = [...this.kinds.slice(-11),kind];
  }
  async boundary(signal: AbortSignal): Promise<string | undefined> {
    if (this.checking || signal.aborted || this.opened.size) return;
    const p = this.config.policy, at = this.now();
    const trigger = this.special ?? (this.peak >= p.similar ? 'similar' : this.calls >= p.calls ? 'calls' :
      this.calls && at-this.since >= p.seconds*1000 ? 'elapsed' : undefined);
    if (!trigger) return;
    const prev = this.previous;
    const facts = {calls:this.calls,errors:this.errors,similar:this.peak,repeatedResults:this.repeated,writes:this.writes};
    const state = JSON.stringify({goal:this.goal.slice(0,900), requiredEvidence:this.evidence.slice(0,500),
      previous:prev && {decision:prev.decision,calls:prev.calls,repeatedResults:prev.repeatedResults,writes:prev.writes},
      latest:{...facts,actions:this.kinds}, limits:'Only activity metadata. Other tools can change state. Different results may be useful. No file edits required for research. If uncertain choose unknown.'});
    this.special=undefined;this.since=at;this.calls=this.errors=this.writes=this.repeated=this.run=this.peak=0;
    const samples=this.samples;this.samples=[];this.kinds=[];this.checking=true;
    try {
      const bounded = AbortSignal.any([signal,AbortSignal.timeout(p.timeoutMs)]);
      let answers: ProgressAnswers | undefined;
      if (!sensitive.test(state)) {
        try { answers = await this.config.assess(state,bounded); } catch { /* advisory service unavailable */ }
      }
      if (signal.aborted) return;
      if (bounded.aborted) answers=undefined;
      let decision = decideProgress(answers,this.config.confidence,prev?.streak ?? 0);
      // A repeated family alone is not proof of a loop. Ask for the missing
      // discriminating fact when a whole second inspection window also lacks gain.
      const outcome = answers?.outcome_v1;
      if (decision === 'uncertain' && outcome?.choice === 'no' && outcome.confidence >= this.config.confidence &&
          facts.similar >= p.similar && !facts.writes && facts.repeatedResults >= p.similar-1)
        decision = prev?.streak ? 'reassess' : 'redirect';
      const streak = decision==='redirect' || decision==='reassess' ? (prev?.streak ?? 0)+1 : 0;
      const planner = streak === 2 && this.reassessPlan ? await this.reassessPlan(state,signal).catch(()=>'uncertain' as const) : undefined;
      if (signal.aborted) return;
      const receipt: ProgressReceipt = {step:this.step,at,trigger,decision,...facts,streak,samples,answers,...(planner && {planner})};
      await this.record(receipt);
      this.previous=receipt;
      if (signal.aborted) return;
      if (planner==='verify') return 'Planner advisory only: identify the specific unresolved question and the smallest discriminating check. Do not repeat earlier checks without a changed premise. Original scope and permissions still apply.';
      if (planner==='implement') return redirect;
      if (decision==='reassess') return reassess;
      if (decision==='redirect') return redirect;
      if (trigger==='recovery') return 'Resume the existing step. Reconcile retained findings and uncertain effects before further work. Do not restart discovery from scratch.';
      return;
    } finally {this.checking=false;}
  }
}
