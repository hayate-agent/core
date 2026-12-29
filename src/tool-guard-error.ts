/** Only host-created guard denials receive a specific, model-visible reason.
 * Never forward an arbitrary exception's message, properties or string conversion.
 */
export type ToolGuardCode = "routing_denied" | "routing_owned" | "routing_mandate_mismatch" | "fixed_read" | "operator_task_closed" | "report_only" | "dispatcher_required" | "review_required" | "worker_orchestration_denied" | "authority_revoked" | "result_not_ready" | "deadline_expired" | "execution_cancelled" | "parent_decision_pending" | "parent_update_incoming" | "ownership_lost" | "parent_mandate_missing" | "dispatcher_unavailable" | "continuation_budget_exhausted" | "continuation_assessment_required" | "swarm_scope" | "sudo_secret" | "external_tool_denied" | "wait_polling";

const codes = new WeakMap<object, ToolGuardCode>();

export class ToolGuardError extends Error {
  constructor(code: ToolGuardCode, message: string) {
    super(message);
    this.name = "ToolGuardError";
    codes.set(this, code);
  }
}

export function toolGuardDenialReason(error: unknown): string {
  const code = error !== null && (typeof error === "object" || typeof error === "function") ? codes.get(error) : undefined;
  switch (code) {
    case "operator_task_closed": return "operator_task_closed: This order is operator-completed, unresolved or belongs to an older generation. Do not validate, resume, replace or reopen it without fresh explicit operator or registered schedule authority.";
    case "report_only": return "report_only: Completion consistency check is tool-free. Report existing facts honestly; failed required outcomes remain blocked, never manufacture success or repeat effects.";
    case "review_required": return "review_required: Core review gate blocked this action; review the current changeset first.";
    case "worker_orchestration_denied": return "worker_orchestration_denied: Tool orchestration is not permitted in this execution context; return a result or blocker.";
    case "deadline_expired": return "deadline_expired: This execution's deadline has elapsed; stop this saved execution. This does not impose a global build or deployment ban.";
    case "execution_cancelled": return "execution_cancelled: This execution or its parent was stopped or cancelled; do not continue this execution.";
    case "parent_decision_pending": return "parent_decision_pending: This tool was not run. Stop tool use now; return the retained facts and STEP-STATUS: progress: reconcile parent update. The host must apply the pending decision before further work. This is neither permanent revocation nor permission to replay effects.";
    case "parent_update_incoming": return "parent_update_incoming: This tool was not run. An update for this step from the parent conversation follows as the next message. Read it, apply it within the original mandate and continue the same step. Repeat this call only if it is still right. Do not end the step because of this notice.";
    case "ownership_lost": return "ownership_lost: This turn no longer owns the execution; stop using this stale turn and return control to the host.";
    case "parent_mandate_missing": return "parent_mandate_missing: No live parent mandate is available for this continuation; return the result or blocker without starting more work.";
    case "result_not_ready": return "result_not_ready: This execution has no completed result yet. Do not treat it as completed or replay its work; inspect its scoped status/checkpoint. This is not evidence of operator revocation.";
    case "authority_revoked": return "authority_revoked: The host could not validate this action's execution authority. This code alone does not establish an operator revocation. Do not replay or create a replacement; return control for host state reconciliation.";
    case "continuation_assessment_required": return "continuation_assessment_required: Independent evidence-bound review must settle before productive effects. The mandate remains open; retain results and monitoring, do not replay work or invent an operator stop.";
    case "continuation_budget_exhausted": return "continuation_budget_exhausted: Productive follow-up budget exhausted; no work tool was executed. Status-only dependency rechecks remain allowed until the fixed deadline. Record waiting or a blocked next step; do not disguise productive work as waiting.";
    case "dispatcher_required": return "dispatcher_required: Dispatcher is enabled and available. Delegate shell and implementation work through plugin_dispatch; worker failure does not permit Main takeover. The dispatcher retains and reconciles the interrupted execution.";
    case 'routing_owned': return 'routing_owned: An execution already owns this turn. Inspect plugin_dispatch status; do not resubmit or take over. A submitted-plan assignment includes all submitted items, not just the first. Open todos are not proof of unassigned work.';
    case 'routing_mandate_mismatch': return 'routing_mandate_mismatch: No submission. The operator message exceeds the 8000-character turn limit. Do not truncate it or infer a general permission denial.';
    case 'routing_denied': return 'routing_denied: This specific tool or route is not allowed. Do not retry or bypass it. This does not imply a general prohibition on delegation.';
    case 'fixed_read': return 'fixed_read: only read of the single assigned relative path is allowed. No other tools or effects.';
    case "swarm_scope": return "swarm_scope: Parallel swarm members may only use read/grep/find/ls and write/edit inside their operator-approved targets. Do not touch other targets; report what remains as a gap.";
    case "external_tool_denied": return "external_tool_denied: This tool is not allowed for the requesting MCP identity. Do not use another tool to bypass the restriction.";
    case "wait_polling": return "wait_polling: The shell command would block this turn sleeping/polling longer than the host allows; it was not run. Check the state once now without sleeping. If it is still pending, schedule the follow-up check with plugin_background_job (delayMs) when available, otherwise end the turn and report what you are waiting for. Do not split the wait into several shorter sleeps.";
    case "sudo_secret": return "sudo_secret: The superadmin TOTP secret is not accessible to agent tools. Superadmin mode is enabled only by the operator with /sudo.";
    case "dispatcher_unavailable": return "dispatcher_unavailable: The required dispatcher is unavailable; this action is blocked.";
    default: return "Tool guard blocked this action; authorization could not be established.";
  }
}
