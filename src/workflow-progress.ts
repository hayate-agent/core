import { randomUUID } from 'node:crypto';
import type { Address, Channel, CommandStatus, Inbound } from './types.js';
import type { PluginTool } from './plugins.js';

// One presentation channel for slash commands and their model-invoked tools.
// This never participates in admission, execution, retry or completion checks.
export function commandReporter(command: string, send: (event: CommandStatus) => void) {
  const runId = randomUUID();
  let seq = 0, finished = false;
  return (phase: string, state: CommandStatus['state'] = 'running') => {
    if (finished) return;
    finished = ['completed', 'failed', 'blocked', 'cancelled', 'unknown'].includes(state);
    try { send({ command, runId, seq: ++seq, state, phase: phase.slice(0, 120) }); }
    catch { /* a display failure must never retry or fail an operation */ }
  };
}

const workflows = new Map([
  ['plugin_commit_and_push', 'commit-and-push'],
  ['plugin_pr_review_workflow', 'pr-and-review'],
  ['plugin_pr_operations', 'pr-operations'],
]);
const phases = new Map([
  ['prepare','Prepare'], ['review','Review'], ['record','Record review'], ['merge','Merge'],
  ['inspect','Inspect'], ['diff','Diff'], ['review-snapshot','Review snapshot'],
  ['create','Pull request'], ['checked-merge','Merge checks'],
]);
const publicStages = new Set(['Validation policy','Review and validation','Commit','Commit and push']);

export function workflowTarget(input: Inbound | undefined, workerTarget: () => Address | undefined) {
  if (!input) return;
  const address = input.replyTo?.channel === 'dispatch' || input.replyTo?.channel === 'subagents'
    ? workerTarget() : input.replyTo;
  if (address?.channel === 'workspaces') return { ...address };
}

export function withWorkflowProgress(tool: PluginTool, destination: (key: string) => Address | undefined,
    channels: () => ReadonlyMap<string, Channel>): PluginTool {
  const command = workflows.get(tool.name);
  if (!command) return tool;
  return { ...tool, async execute(input, context) {
    // Resolve only the active turn's own reply address (or its host-owned
    // parent), never a selected chat, a tool argument or a previous turn.
    let target: Address | undefined;
    try { target = destination(context.sessionKey); } catch { /* no trusted destination */ }
    if (!target) return tool.execute(input, context);
    const to = target;
    // Keep the command key identical to the UI's legacy tool mapping so
    // native updates replace the fallback rather than creating a second card.
    const report = commandReporter(command, event => channels().get(to.channel)?.commandStatus?.(to, event));
    const action = tool.name === 'plugin_pr_operations' ? input.operation : input.action;
    report(typeof action === 'string' ? phases.get(action) ?? 'Repository' : 'Repository');
    try {
      const output = await tool.execute(input, { ...context, reportProgress(phase, state) {
        if (publicStages.has(phase)) report(phase, state);
      } });
      // A successful tool call can return a blocked review. Never interpret
      // free-form findings, command output or transport success as a merge.
      let state: CommandStatus['state'] = tool.name === 'plugin_pr_operations' &&
        (action === 'inspect' || action === 'diff' || action === 'review-snapshot') ? 'completed' : 'unknown';
      if (typeof output === 'string' && output.length <= 1_000_000) {
        try {
          const result = JSON.parse(output);
          if (tool.name === 'plugin_commit_and_push' && result?.committed === true && (input.noPush === true || result.pushed === true)) state = 'completed';
          if (tool.name === 'plugin_pr_review_workflow' && result?.reviewId) {
            if (result.outcome === 'blocked') state = 'blocked';
            else if (action === 'prepare' || result.outcome === 'pass') state = 'completed';
          }
        } catch { /* unstructured output: the effect is unconfirmed */ }
      }
      report('Workflow result', state);
      return output;
    } catch (error) {
      const uncertain = context.signal?.aborted || (error as {effect?: string})?.effect === 'unknown' ||
        /effect unknown/i.test(error instanceof Error ? error.message : '');
      report('Check repository before retrying', uncertain ? 'unknown' : 'failed');
      throw error;
    }
  } };
}
