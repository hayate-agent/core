import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../dist/config.js";
import { defaultPluginFiles } from "../dist/default-plugin-files.js";
import { PluginHost } from "../dist/plugins.js";
import { workflowTools } from "../dist/workflow-tools.js";

test("built Hayate loads Work Items without an explicit plugin or credentials", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "hayate-default-work-items-"));
  const host = new PluginHost();
  try {
    const config = defaultConfig({ home });
    const files = defaultPluginFiles(config.plugins ?? [], config.workItems);
    assert.equal(files.length, 1);
    await host.load(files, { home, cwd: home, agent: "test", foregroundWork: async work => work() }, []);
    const selected = workflowTools(["read"], false, false, false, config.workItems)!;
    assert.deepEqual(selected.filter(name => name.startsWith("plugin_work_items_")).sort(), [...host.tools.keys()].sort());
    const tool = host.tools.get("plugin_work_items_list_providers");
    assert.ok(tool);
    const result = JSON.parse(await tool.execute({}, { sessionKey: "test" } as never) as string);
    assert.deepEqual(result.providers.map((p: { provider: string }) => p.provider), ["internal"]);
    assert.deepEqual(host.updateBlockers(), []);
  } finally {
    await host.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("default can be opted out or superseded by an explicit Work Items plugin", () => {
  assert.deepEqual(defaultPluginFiles([], defaultConfig({ workItems: false }).workItems), []);
  assert.ok(!workflowTools(["read"], false, false, false, false)?.some(name => name.startsWith("plugin_work_items_")));
  assert.deepEqual(workflowTools([], false, false, false, true), []);
  assert.equal(workflowTools(undefined, false, false, false, true), undefined);
  assert.deepEqual(defaultPluginFiles(["plugins/work-items/index.mjs"]), []);
  assert.throws(() => defaultConfig({ workItems: "false" } as never), /workItems must be a boolean/);
});
