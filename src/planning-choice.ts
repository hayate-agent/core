import { PLANNING_BANK } from './builtin-plugins/typesafe-question-banks.js';
import type { TypeSafeAPI } from './builtin-plugins/typesafe-api-plugin.js';
import type { PlanningPolicy } from './work-routing.js';

export type PlanningChoice = 'simple' | 'medium' | 'high' | 'unknown';
export type ClassifyPlanning = (main: string, assignment: string, signal: AbortSignal, classifier?: string) => Promise<PlanningChoice>;

/** Advisory only: never generates instructions, worker IDs, authority or a verdict. */
export async function classifyPlanning(api: TypeSafeAPI, assignment: string, signal: AbortSignal): Promise<PlanningChoice> {
  signal.throwIfAborted();
  if (!assignment.trim() || Buffer.byteLength(assignment) > 16000 ||
      /authorization\s*[=:]|bearer\s+\S+|(?:api[_-]?key|password|secret|token)\s*[=:]\s*\S+|-----BEGIN [^-]*PRIVATE KEY-----/i.test(assignment)) return 'unknown';
  let value: string | undefined;
  try { value = await api.choose(PLANNING_BANK, JSON.stringify({ assignment }), signal); }
  catch { /* An unavailable classifier never implies a simple task. */ }
  signal.throwIfAborted();
  return value === 'simple' || value === 'medium' || value === 'high' ? value : 'unknown';
}

export function plannerFor(policy: PlanningPolicy, choice: PlanningChoice, task: string) {
  const selected = choice === 'simple' || choice === 'medium' ? policy[choice] : 'dispatcher';
  return selected === 'none' && task.length > 4000 ? 'dispatcher' : selected;
}
