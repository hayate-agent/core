import { holdCause } from './worker-continuity.js';
import { trace as routeTrace } from './benchmark/route-trace.js';
import type { Inbound } from "./types.js";
import type { AssessmentBackend as ReviewBackend } from "./assessment-backend.js";
import type { CompletionAuthorization, CompletionPrompt, CompletionDiagnosticSink } from "./validator.js";
import { ValidatorRegistry, completionFailureDetail, reassessmentPrompt } from "./validator.js";
import { renderCompletionPrompt } from "./completion-budget.js";
import { createHash } from "node:crypto";
import { decisionState } from './builtin-plugins/typesafe-decision-plugin.js';
import { acceptanceGap } from "./done-contract.js";
import { assessCompletion as validate, legacyLLMProvider } from "./builtin-plugins/completion-validator-plugin.js";
export type { CompletionAuthorization, CompletionDiagnostic, CompletionDiagnosticSink, CompletionPrompt } from "./validator.js";

/** Same bounded allowance as a real Dispatcher step: queue/prefill/reasoning can
 * exceed30s on the explicitly configured model. Explicit operator limits win. */
export const DEFAULT_COMPLETION_TIMEOUT_MS = 120000;
export function completionTimeout(configured?: number): number { return configured ?? DEFAULT_COMPLETION_TIMEOUT_MS; }
/** Non-authorizing policy identity: changed provider/budget permits ONE fresh
 * read-only assessment, not effect replay or reset of productive budgets. */
export function privateToolBatch(tools:NonNullable<Inbound['completionContext']>['tools']) {
  return !!tools?.some(tool=>!decisionState({promptText:JSON.stringify(tool)} as Parameters<typeof decisionState>[0]));
}
export function assessmentPolicyStamp(registry?: ValidatorRegistry, settings?: unknown, timeoutMs = DEFAULT_COMPLETION_TIMEOUT_MS): string | undefined {
  let p; try { p = registry?.current; } catch { return; } if (!p) return;
  const version = p.name === 'typesafe-dispatch' ? 6 : 5;
  return `assessment-boundary-v${version}:${createHash("sha256").update(JSON.stringify([p.name, p.version, p.maxPromptBytes ?? 56000, p.maxAuthorityPromptBytes, timeoutMs, settings])).digest("hex")}`;
}

/** Model judge used once when a non-model classifier answers "uncertain". */
export interface CompletionCrossCheck { backend: ReviewBackend; model?: string }

/** Compatibility entry point. Host authority and ownership fences remain outside providers.
 * Plugin results are advisory; execution/worker precedence is enforced by existing callers.
 * Embedders must supply an explicitly selected registry; there is no implicit cloud provider.
 */
/** Captures an "uncertain" answer's own rationale; a missing one is a marked placeholder. */
const gaps = new WeakMap<Inbound, import("./done-contract.js").AcceptanceGap>();
function observeUncertainty<P extends { assess(request: any): Promise<unknown> }>(provider: P) {
  let cause: ReturnType<typeof holdCause>;
  let announcedNext: string | undefined;
  let uncertainty: ReturnType<typeof completionFailureDetail>;
  let reviewed: { next: string; review: NonNullable<NonNullable<Inbound['continuation']>['repetitionReview']> } | undefined;
  const observed = { ...provider, async assess(request: Parameters<P["assess"]>[0]) {
    reviewed = undefined;
    announcedNext = undefined;
    const result = await provider.assess(request);
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const answer = result as Record<string, unknown>;
      cause = answer.state==='blocked'||answer.state==='waiting'?holdCause(answer.holdCause):undefined;
      if (answer.state === 'continue' && answer.announcedOnly === true && typeof answer.next === 'string') announcedNext = answer.next.trim();
      const review = answer.repetitionReview as { evidence?: unknown; reason?: unknown } | undefined;
      if (answer.state === 'continue' && typeof answer.next === 'string' && answer.next.trim() && answer.next.length <= 4000 &&
          review && typeof review.evidence === 'string' && review.evidence.trim() && review.evidence.length <= 2000 &&
          typeof review.reason === 'string' && review.reason.trim() && review.reason.length <= 2000)
        reviewed = { next: answer.next.trim(), review: { evidence: review.evidence.trim(), reason: review.reason.trim() } };
      if (answer.state === "uncertain") {
        const own = [answer.reason, answer.next].find(value => typeof value === "string" && value.trim());
        uncertainty = completionFailureDetail(own ? { cause: "uncertain", reason: own } :
          { cause: "uncertain", reason: "Provider returned uncertainty without a rationale.", generated: true });
      }
    }
    // A choice-only provider cannot authorize another worker from a generic
    // unfinished label. Preserve the structured gap through legacy projection.
    if (result && typeof result === "object" && (result as any).state === "continue" && request.input.doneContract) {
      const gap = acceptanceGap((result as any).acceptance, request.input.doneContract);
      if (!gap) {
        uncertainty = completionFailureDetail({ cause: "uncertain", reason: "Validator continuation lacks a valid criterion/evidence gap for the frozen acceptance contract." });
        return { state: "uncertain", reason: uncertainty?.reason };
      }
      gaps.set(request.input, gap);
    }
    return result;
  } } as P;
  return { observed, uncertainty: () => uncertainty,
    attach: (result: Inbound['continuation']): Inbound['continuation'] => cause && (result?.state==='blocked'||result?.state==='waiting') ? {...result,holdCause:cause} : result?.state === 'continue'
      ? { ...result, ...(reviewed && reviewed.next === result.next ? { repetitionReview: reviewed.review } : {}),
          ...(announcedNext && announcedNext === result.next ? { announcedOnly: true as const } : {}) } : result };
}

export async function assessCompletion(backend: ReviewBackend, input: Inbound, reply: string,
  authorization: CompletionAuthorization | undefined, signal: AbortSignal,
  model: string | undefined = undefined, now = Date.now, promptStrategy?: CompletionPrompt,
  diagnostic?: CompletionDiagnosticSink, timeoutMs = 10000, registry?: ValidatorRegistry,
  crossCheck?: () => Promise<CompletionCrossCheck | undefined>, progressNeeded = false, requireScopeProof = false): Promise<NonNullable<Inbound["continuation"]> | undefined> {
  gaps.delete(input);
  const finalize = (result: NonNullable<Inbound["continuation"]> | undefined) => {
    if (result?.state !== "continue" || !input.doneContract) return result;
    const gap = gaps.get(input); gaps.delete(input);
    if (!gap || !acceptanceGap(gap, input.doneContract)) { diagnostic?.("inconclusive"); return; }
    return { ...result, acceptance: gap };
  };
  const checkpoint = input.continuation;
  const permitted = () => input.source !== "api" &&
    (input.sessionKey !== "improvement:nightly" || authorization?.purpose === "nightly-closure") &&
    !signal.aborted && !!authorization?.task.trim() &&
    (authorization.expiresAt === undefined || (Number.isSafeInteger(authorization.expiresAt) && authorization.expiresAt > now())) &&
    input.continuation === checkpoint;
  if (!permitted()) { diagnostic?.("unavailable"); return; }
  if (!registry) throw Error("Completion-check provider registry is required; no implicit validator fallback");
  const provider = registry.current;
  if (!provider || !promptStrategy) { diagnostic?.("unavailable"); return; }
  // A choice-only provider cannot account for semantic advancement. Its
  // contract-gap/uncertainty cross-check returns early below, so attach this
  // requirement BEFORE freezing the shared prompt, not just in the later
  // classifier-success branch. Optional progress silently charged productive
  // research/test turns as stagnation when the Git cwd was unchanged.
  const shape = input.completionContext?.retained?.technical?.retryShape;
  if (shape) promptStrategy = reassessmentPrompt(promptStrategy, { cause: "invalid_shape", shape });
  const accountingRequired = progressNeeded;
  const strategy = accountingRequired ? ((...args: Parameters<CompletionPrompt>) => `${promptStrategy(...args)}\nHOST REPETITION REVIEW: A repetition count signals missing advancement evidence, not proof of futile work or revoked authority. Independently compare concrete retained outcomes, previous attempts and the open acceptance criterion. For continue, include repetitionReview:{evidence:string,reason:string}: cite specific existing evidence and explain why this exact next action is useful and not replay of a failed/unchanged approach. A genuinely useful diagnostic or alternative step may be admitted without claiming a completed milestone. Keep the SAME evidence/reason for the SAME substantive justification; changing wording is not new evidence. If all safe approaches are exhausted and another attempt would change neither evidence nor outcome, return blocked with the specific evidence. An assessment error/unknown is uncertain, not semantic blockage; real stops, dependencies, deadlines and uncertain effects still bind.\nHOST PROGRESS ACCOUNTING: In the independent model response, include progress:{advanced:boolean,fingerprint:string} for every decided verdict. Compare THIS turn's actual evidence with the retained prior results. A newly verified diagnosis, base/candidate comparison, test correction, research conclusion or delivered outcome can advance the authorized work even when the default Git cwd is unchanged and publication is still pending. Merely running checks, writing a report, rewording a next step, repeated unchanged results, timestamps and durations do not. Use advanced=false if no distinct advancement is evidenced. For the same substantive outcome keep the SAME fingerprint: 1-200 ASCII letters/digits/spaces or ._:/-, starting with a letter/digit. This accounting is independent of permission: preserve the original scope, real stops, dependency holds and acceptance gap; never manufacture progress to avoid a hold.`) : promptStrategy;
  let prompt: string | undefined;
  try {
    // Optional raw tool transcripts may contain credentials, including in
    // adjacent calls/results. Drop the whole batch before either budget pass.
    // Never edit the report, mandate or contract; the provider still checks
    // the complete rendered export and no other provider sees refused data.
    const tools=input.completionContext?.tools;
    const projection=provider.name==='typesafe-dispatch' && tools && privateToolBatch(tools)
      ? {...input,completionContext:{...input.completionContext!,tools:tools.map(({name,error})=>({name,error,omitted:true as const}))}}
      : input;
    prompt = renderCompletionPrompt(strategy, projection, reply, authorization!, now, provider.maxPromptBytes);
    // A provider's declared bound remains hard unless its trusted binding
    // explicitly opts into a larger authority budget backed by its transport.
    // Authority is never shortened; optional evidence is still projected.
    // A clipped report is not a request for the worker to regenerate evidence.
    // Use the explicitly advertised ceiling before freezing the shared judge input.
    const clipped = () => prompt?.includes('[reply truncated]') || prompt?.includes('[reply omitted: prompt budget]');
    // The same holds for tool evidence: a long mandate used to push every call out of the routine budget. The judge
    // then reported missing proof and sent finished workers back. The oldest call is dropped first, so it decides.
    const oldest = projection.completionContext?.tools?.[0];
    const evidenceDropped = () => !!oldest && !prompt?.includes(JSON.stringify(oldest));
    if (provider.maxAuthorityPromptBytes !== undefined && (prompt === undefined || clipped() || evidenceDropped()))
      prompt = renderCompletionPrompt(strategy, projection, reply, authorization!, now, provider.maxAuthorityPromptBytes) ?? prompt;
  }
  catch { diagnostic?.("unavailable"); return; }
  if (prompt === undefined) { diagnostic?.("unavailable"); return; }
  const execute = async () => {
    if (!permitted()) { diagnostic?.("unavailable"); return; }
    // The execution timeout belongs to actual provider work, NOT time spent
    // queued behind already-running workers for shared host model capacity.
    routeTrace()?.mark('assessment',input.id,model);
    if(provider.requiresModel===false) routeTrace()?.mark('gap',input.id);
    const { observed, uncertainty, attach } = observeUncertainty(provider);
    try {
      return attach(await validate(backend, input, reply, authorization, signal, model, now, promptStrategy,
        (category, detail) => diagnostic?.(category, category === "inconclusive" ? uncertainty() : detail), timeoutMs, observed, prompt));
    } finally { routeTrace()?.mark('assessment-end',input.id); }
  };
  // A classifier below its confidence floor is not a semantic blocker. When a
  // model judge is configured, it decides once on the SAME exact authority and
  // evidence instead of handing a routine verdict to Main as a question.
  const original = diagnostic;
  let held: [Parameters<CompletionDiagnosticSink>[0], Parameters<CompletionDiagnosticSink>[1]] | undefined;
  const classifier = provider.requiresModel === false && !!crossCheck;
  if (classifier) diagnostic = (category, detail) => { held = [category, detail]; };
  let result;
  try { result = provider.requiresModel !== false && backend.admit ? await backend.admit(execute, signal) : await execute(); }
  catch { held = undefined; original?.(signal.aborted ? "unavailable" : "technical"); return; }
  diagnostic = original;
  // A finite step bank has no answer carrying the exact step/decision pair for
  // scope reconciliation. Only the configured cross-check can supply that proof.
  // Never bypass a refused export, transport error or missing provider.
  if (classifier && (requireScopeProof && result || !result && held?.[0] === "inconclusive") && permitted()) {
    if (requireScopeProof) result = undefined;
    let judge: CompletionCrossCheck | undefined;
    try { judge = await crossCheck!(); } catch { judge = undefined; }
    // Reuse the frozen classifier prompt, including its evidence projection and
    // timestamp. Re-rendering could change authority/evidence between judges.
    if (judge?.model) {
      routeTrace()?.mark('crosscheck',input.id,judge.model);
      // The judge decides: its own rationale (or a generated placeholder), never the classifier's.
      const judged = observeUncertainty(legacyLLMProvider);
      const run = () => validate(judge!.backend, input, reply, authorization, signal, judge!.model, now, promptStrategy,
        (category, detail) => original?.(category, category === "inconclusive" ? judged.uncertainty() : detail), timeoutMs, judged.observed, prompt);
      try { result = judged.attach(judge.backend.admit ? await judge.backend.admit(run, signal) : await run()); }
      catch { original?.(signal.aborted ? "unavailable" : "technical"); return; }
      finally { routeTrace()?.mark('crosscheck-end',input.id); }
      return permitted() ? finalize(result) : undefined;
    }
  }
  // Choice-only classifiers cannot emit progress identities. Near a stagnation
  // boundary, independently reconcile both advancement AND whether another
  // attempt is useful. A real stop/wait verdict must not be discarded while
  // retaining the optimistic classifier's continue. No new authority is granted.
  // Waiting is also a charged work outcome: remote deployment/verification can
  // advance while the next dependency is still pending. Choice-only waiting
  // verdicts must get the same independent milestone accounting as continue.
  if (classifier && progressNeeded && (result?.state === "continue" || result?.state === "waiting") && !result.progress && permitted()) {
    let judge: CompletionCrossCheck | undefined;
    try { judge = await crossCheck!(); } catch { /* missing progress is not progress */ }
    if (judge?.model) {
      const judged = observeUncertainty(legacyLLMProvider);
      const run = () => validate(judge!.backend, input, reply, authorization, signal, judge!.model, now, promptStrategy,
        undefined, timeoutMs, judged.observed, prompt);
      try {
        routeTrace()?.mark('crosscheck',input.id,judge.model);
        const assessed = judged.attach(judge.backend.admit ? await judge.backend.admit(run, signal) : await run());
        if (assessed && ["blocked", "waiting", "completed"].includes(assessed.state)) result = assessed;
        else if (assessed?.state === "continue") {
          // Review must justify the action actually scheduled. A progress-only
          // cross-check cannot attach a permit for a different suggested step.
          const sameAction = assessed.next === result.next;
          result = { ...result, ...(assessed.progress && (sameAction || result.state === 'waiting') ? { progress: assessed.progress } : {}),
            ...(sameAction && result.state === 'continue' && assessed.repetitionReview
              ? { repetitionReview: assessed.repetitionReview } : {}) };
        }
      } catch { /* retain classifier verdict without progress credit */ }
      finally { routeTrace()?.mark('crosscheck-end',input.id); }
    }
  }
  if (held) original?.(held[0], held[1]);
  return permitted() ? finalize(result) : undefined;
}
