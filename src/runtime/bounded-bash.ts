import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';

/** Bound one shell operation, not the task's lifetime. Explicit command budgets
 * remain available for intentional long builds. The SDK kills the process group
 * and returns a failed tool result; neither host nor worker may assume rollback.
 */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export function createBoundedBashTool(cwd: string, options?: Parameters<typeof createBashToolDefinition>[1]) {
  const base = createBashToolDefinition(cwd, options);
  return {
    ...base,
    description: `${base.description} Commands default to a 120-second deadline. Supply an explicit finite timeout in seconds for intentional longer work. On timeout, prior effects are unknown: inspect actual state before retrying; narrow recursive searches instead of replaying them. A shell timeout does not close or cancel the task.`,
    async execute(...args: Parameters<typeof base.execute>) {
      const [id, input, signal, onUpdate, ctx] = args;
      return base.execute(id, { ...input, timeout: input.timeout ?? DEFAULT_BASH_TIMEOUT_SECONDS }, signal, onUpdate, ctx);
    },
  };
}
