const workItemsTools = [
  "list_providers", "describe_capabilities", "list_tasks", "get_task", "create_task", "update_task",
  "complete_task", "reopen_task", "list_projects", "get_project", "create_project", "set_task_project",
  "list_assignable_users", "set_task_assignees", "invoke_provider_action", "list_assignment_events",
].map(operation => `plugin_work_items_${operation}`);

/** Keep bundled workflow tools reachable under explicit nonempty runtime selection.
 * An explicitly empty list still disables all model-visible tools.
 */
export function workflowTools(tools: string[] | undefined, memory: boolean, review: boolean, explicitChatJobs = false, workItems = false): string[] | undefined {
  if (!tools?.length) return tools;
  return [...new Set([...tools, "plugin_message", "plugin_operator_rules", "plugin_cron_checkpoint", "plugin_tasks", "plugin_task_continuation", "plugin_subagent", "plugin_loop", "plugin_improvement_evaluate", "plugin_context_maintenance", "plugin_session_history", "plugin_session_query", ...(explicitChatJobs ? ["plugin_background_job"] : []), ...(memory ? ["plugin_memory"] : []), ...(review ? ["plugin_review"] : []), ...(workItems ? workItemsTools : [])])];
}
