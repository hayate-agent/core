import type { Harness } from "./harness.js";
import { ToolGuardError } from "./tool-guard-error.js";
import { repetitions } from "./repetition-budget.js";

const orchestration = new Set(["plugin_dispatch_decisions", "plugin_work", "plugin_worker_tasks", "plugin_dispatch", "plugin_subagent", "plugin_loop", "plugin_task_continuation", "plugin_improvement_evaluate"]);

/** Validate stored provenance, not natural-language scope. Main reasons within
 * the original mandate; permissions, approvals, review and worker gates remain. */
export function guardResultOrchestration(harness: Harness, key: string, tool: string, args?: unknown): void {
  const input = harness.sessions.get(key)?.current;
  if (input?.source !== "host") return;
  const mandate = harness.resultMandate(input);
  const plan = args as { action?: unknown; state?: unknown } | null;
  // A validated host result may inspect its parent's existing executions even
  // without productive continuation authority (for example an API-only turn).
  // The caller's host-event guard and dispatcher's parent scope still apply.
  if (["plugin_dispatch", "plugin_worker_tasks"].includes(tool) && plan?.action === "status") return;
  if (!mandate && orchestration.has(tool)) throw new ToolGuardError("parent_mandate_missing", "Result orchestration requires a live stored parent mandate");
  if (!mandate) return;
  // Reporting a blocker/completion or inspecting existing work is still valid at
  // the limit. Do not misreport exhausted productive budget as revoked authority.
  const session = harness.sessions.get(key)!;
  const task = session.tasks?.find(task => task.id === mandate.taskId) ?? session.task;
  // A completed task-bound result must be readable before the independent
  // assessor can recognize a novel milestone. Keep effects fenced until that
  // assessment settles and renews the parent's semantic allowance. Never exempt
  // arbitrary shell or recovery/control tools merely because they claim to read.
  // Maintenance uses the same bound execution and authority as ordinary steering.
  const decision = tool==='plugin_dispatch' && plan?.action==='decide' ||
    tool==='plugin_dispatch_decisions' && ['status','read','consolidate'].includes(String(plan?.action));
  if (task && input.hostEvent?.assessmentStalled && decision &&
      (args as {id?:string}).id===input.hostEvent.executionId &&
      harness.settledChildDecision(key,task,input.hostEvent.executionId)) return;
  if (task && input.hostEvent?.assessmentStalled && tool==='plugin_dispatch_recovery' &&
      (plan?.action==='evidence' || plan?.action==='continue') && (args as {id?:string}).id===input.hostEvent.executionId &&
      harness.stalledRecoveryAllowed(input)) return;
  const reconciliationRead = !!task && harness.resultReconciliationAllowed(key) && (
    ["read", "grep", "find", "ls"].includes(tool) ||
    tool === "plugin_subagent" && ["list", "result"].includes(String(plan?.action)) ||
    tool === "plugin_task_continuation");
  // A queued parent admission belongs to its exact non-host turn. An unrelated
  // child result can never borrow it for productive effects.
  if ((!task || repetitions(task) >= 20) && !reconciliationRead &&
      !(tool === "plugin_task_continuation" && plan?.state !== "continue") &&
      !(["plugin_dispatch", "plugin_worker_tasks"].includes(tool) && plan?.action === "status"))
    throw new ToolGuardError("continuation_assessment_required", `Task ${mandate.taskId}: independent assessment required before effects; retained result/status reconciliation only`);
}
