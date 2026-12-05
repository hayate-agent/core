import { sessionQueryPlugin } from "./builtin-plugins/session-query-plugin.js";
import type { PluginModule } from "./plugins.js";
import type { SessionHistorySource } from "./session-history.js";

/** The backend is mandatory and hash-pinned by the normal build. A missing
 * published source fails materialization, never silently disables the tool.
 */
export async function sessionQueryHost(source: SessionHistorySource): Promise<PluginModule> {
  return sessionQueryPlugin(source);
}
