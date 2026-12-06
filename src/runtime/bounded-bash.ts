import { createBashToolDefinition, createLocalBashOperations } from '@earendil-works/pi-coding-agent';
import { progressShellOperations } from './shell-progress.js';

/** Bound one shell operation, not the task's lifetime. Explicit command budgets
 * remain available for intentional long builds. The SDK kills the process group
 * and returns a failed tool result; neither host nor worker may assume rollback.
 */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export function createBoundedBashTool(cwd: string, options?: Parameters<typeof createBashToolDefinition>[1]) {
  const base = createBashToolDefinition(cwd, options);
  return {
    ...base,
    description: `${base.description} Commands default to a 120-second deadline only when timeout is omitted; this is not a hard 120-second cap. Before starting a potentially long build, test suite, dependency installation or migration, supply an appropriate explicit finite timeout in seconds (for example 1800 for a 30-minute test suite). On timeout, prior effects are unknown: inspect actual state before retrying; narrow recursive searches instead of replaying them. A shell timeout does not close or cancel the task.`,
    parameters: { ...base.parameters, properties: { ...base.parameters.properties,
      idleTimeout: { type: 'number', exclusiveMinimum: 0, description: 'Maximum seconds without new shell output (default 300), independent of the total timeout. Increase BEFORE legitimately silent work; repeated identical output is not progress.' },
      timeout: { ...base.parameters.properties.timeout,
        description: 'Timeout in seconds. Defaults to 120 ONLY when omitted. Set a longer finite value BEFORE starting expected long work, e.g. 600 for a build or 1800 for a full test suite. Explicit values are not capped at 120 seconds.' },
    } },
    async execute(...args: Parameters<typeof base.execute>) {
      const [id, input, signal, onUpdate, ctx] = args;
      const idle = (input as typeof input & { idleTimeout?: number }).idleTimeout ?? 300;
      if (!Number.isFinite(idle) || idle <= 0 || idle * 1000 > 2_147_483_647) throw Error('idleTimeout must be finite positive seconds within the timer range');
      const guarded = createBashToolDefinition(cwd, { ...options, operations: progressShellOperations(
        options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath }), idle * 1000) });
      return guarded.execute(id, { ...input, timeout: input.timeout ?? DEFAULT_BASH_TIMEOUT_SECONDS }, signal, onUpdate, ctx);
    },
  };
}
