import type { PluginServices } from "./plugins.js";
import { ToolGuardError } from "./tool-guard-error.js";

/** A child can narrow existing rights, never shed the external parent's restriction. */
export function guardExternalMcpTool(services: PluginServices, parentOf: (key: string) => string | undefined, key: string, tool: string): void {
  const service = services.get("mcp-gateway");
  if (service?.version !== 1) return;
  const rule = service.implementation as { allowsTool?(key: string, tool: string): boolean };
  if (typeof rule.allowsTool !== "function") return;
  const seen = new Set<string>();
  for (let owner: string | undefined = key; owner && !seen.has(owner); owner = parentOf(owner)) {
    seen.add(owner);
    if (/^plugin:mcp:oauth-[a-f0-9]{64}(?::chat-[0-9a-f-]{36})?$/.test(owner) && rule.allowsTool(owner, tool) !== true)
      throw new ToolGuardError("external_tool_denied", "Tool not permitted for this MCP identity");
  }
}
