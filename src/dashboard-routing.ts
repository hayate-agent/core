import type { Complexity } from './model-roles.js';
import type { PlannedRoute } from './work-routing.js';

// Overrides select installation-approved roles. They never supply endpoints,
// permissions, prompts, arbitrary models or a new main/validator identity.
const options = {
  strategy: ['adaptive', 'full'], simple: ['none','medium','dispatcher'], medium: ['medium','dispatcher'],
  simpleValidator: ['medium','validator'], simpleWorker: ['simple','medium','high'], mediumWorker: ['medium','high'],
  classifier: ['openjev-latest','vllm-sr/d3-mini','Cloudflare/clef'],
} as const;
export type RoutingOverrides = { [K in keyof typeof options]?: typeof options[K][number] };
export function routingOverrides(value: unknown): RoutingOverrides {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([k,v]) =>
      !Object.hasOwn(options,k) || !(options[k as keyof typeof options] as readonly unknown[]).includes(v))) throw Error('Invalid dashboard routing');
  return structuredClone(value) as RoutingOverrides;
}
export function chooseWorker(role: Complexity, overrides?: RoutingOverrides): Complexity {
  return role === 'simple' ? overrides?.simpleWorker ?? role : role === 'medium' ? overrides?.mediumWorker ?? role : role;
}
export function withRouting(plan: PlannedRoute | undefined, values?: RoutingOverrides): PlannedRoute | undefined {
  if (!plan?.planning || !values) return plan;
  const overrides = routingOverrides(values);
  const planning = {...plan.planning};
  if (overrides.simple) planning.simple = overrides.simple;
  if (overrides.medium) planning.medium = overrides.medium;
  if (overrides.simpleValidator === 'validator') delete planning.simpleValidator;
  // An override cannot authorize a new validator that the installation did not approve.
  if (overrides.simpleValidator === 'medium' && plan.planning.simpleValidator !== 'medium') throw Error('Medium validator not approved');
  return {...plan, planning, overrides};
}
