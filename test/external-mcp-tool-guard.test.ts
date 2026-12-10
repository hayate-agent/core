import assert from "node:assert/strict";
import { test } from "node:test";
import { guardExternalMcpTool } from "../src/external-mcp-tool-guard.js";
import { toolGuardDenialReason } from "../src/tool-guard-error.js";

test("operator tool settings apply to the authenticated MCP owner and its descendants only", () => {
  const a = `plugin:mcp:oauth-${"a".repeat(64)}`, b = `plugin:mcp:oauth-${"b".repeat(64)}`;
  const chat = `${a}:chat-705cdd79-e622-4adf-b84e-5a0da2ef6ca4`;
  const parents: Record<string, string> = { child: a, grandchild: "child", chatChild: chat };
  const restrictions = new Map<string, string[]>();
  const implementation = { allowsTool: (owner: string, tool: string) => restrictions.get(owner.split(":chat-")[0]!)?.includes(tool) ?? true };
  const run = (key: string, tool: string) => guardExternalMcpTool({ get: () => ({ version: 1, implementation }) }, key => parents[key], key, tool);
  run(a, "bash");
  restrictions.set(a, ["read"]);
  for (const key of [a, "child", "grandchild", chat, "chatChild"]) {
    run(key, "read");
    assert.throws(() => run(key, "bash"), error => /^external_tool_denied:/.test(toolGuardDenialReason(error)));
  }
  run(b, "bash"); run("console:local", "bash");
  restrictions.set(a, []);
  assert.throws(() => run(a, "read"));
  restrictions.delete(a);
  run("grandchild", "bash");
});
