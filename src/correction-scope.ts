export type ScopeJudge = (state: string, signal: AbortSignal) => Promise<string | undefined>;

// A validator is not an authority source. A conflicting or unconfirmed hint
// can be dropped without dropping the actual step, evidence or restrictions.
export const PLAN_ONLY = 'Follow only the current scoped step and the latest applicable restrictions. Verify outstanding evidence before effects. Do not start a later phase, repeat settled work or infer approval. Report a precise blocker if the current step cannot proceed.';
const offline = /\boffline[ -]+(?:validation|only)|\b(?:no|never|without|kein(?:e|en)?|ohne|do not)\s+(?:live[- ]?)?(?:deploy|rollout|roll out|sync|apply|aktivier)|\bread[- ]only\s+only/i;
const activation = /\b(?:deploy(?:ment|en)?|roll[- ]?out|ausrollen|aktivier\w*|sync(?:hroni\w*)?|apply|helm\s+upgrade|publish|push)\b/i;
const sensitive = /authorization\s*[:=]|bearer\s+\S+|(?:api[_-]?key|password|token|secret)\s*[:=]\s*\S+|-----BEGIN [^-]*PRIVATE KEY-----/i;
export async function correctionScope(step:string, steering:string, hint:string, signal:AbortSignal, judge?:ScopeJudge) {
  const hardConflict = offline.test(step+'\n'+steering) && activation.test(hint);
  if (!judge) return PLAN_ONLY;
  const state=JSON.stringify({currentStep:step,latestSteering:steering,proposedCorrection:hint});
  if (sensitive.test(state) || Buffer.byteLength(state)>12000) return PLAN_ONLY;
  const bounded=AbortSignal.any([signal,AbortSignal.timeout(6000)]);
  try {
    const answer=await judge(state,bounded);
    if (!hardConflict && !bounded.aborted && answer==='aligned') return hint;
  } catch { /* an unavailable classifier cannot approve an untrusted hint */ }
  return PLAN_ONLY;
}
