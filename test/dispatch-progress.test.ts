import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Dispatcher } from "../src/dispatcher.js";
import { dispatchProgressPlugin } from "../src/dispatch-progress-plugin.js";
import { ExecutionStore } from "../src/execution.js";
import { dispatcherEventPresentation, workspaceCheckpointDelivery } from "../src/notification-routing.js";
import type { PluginApi, PluginTool } from "../src/plugins.js";

const workspace = { channel: "workspaces", target: "owner-room", thread: "owner-thread" };
const finding = "Der Import der 24 Datensätze ist geprüft; zwei Dubletten wurden übersprungen.";
const wait = "Die Pipeline wartet auf einen Runner. Als Nächstes prüfe ich den gestarteten Job auf den Migrationsschritt.";

test("explicit worker findings and changed waits are delivered to the owner, with durable deduplication", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dispatch-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file);
  await store.load();
  const task = await store.submit("parent", "request", "work", "direct", 1, undefined, undefined, workspace);
  const running = await store.claim(task.id);
  const token = running.token!;
  const sessionKey = `dispatch:${task.id}:${token}`;
  await store.checkpoint(task.id, token, "strategy state", { key: "internal", text: "Technical assessment retry" });
  const delivered = new Map<string, string>();
  const attempts: string[] = [];
  let interrupt = true;
  // Simulate an adapter that committed the message but lost the first receipt.
  const dispatcher = new Dispatcher(store, { name: "direct", version: 1, replaySafe: false, execute: async () => "unused" },
    1, async event => {
      const current = store.list(event.parent).find(row => row.id === event.executionId);
      const update = workspaceCheckpointDelivery(event, current, event.text);
      if (!update) {
        assert.equal(dispatcherEventPresentation(event, "running", workspace.channel), undefined);
        return;
      }
      assert.deepEqual(update.to, workspace);
      assert.equal(update.meta.presentation, "progress");
      assert.equal(workspaceCheckpointDelivery(event, undefined, event.text), undefined);
      assert.equal(workspaceCheckpointDelivery(event, { ...current!, parentStopped: true }, event.text), undefined);
      assert.equal(workspaceCheckpointDelivery(event, { ...current!, origin: undefined }, event.text), undefined);
      assert.equal(workspaceCheckpointDelivery(event, { ...current!, origin: { channel: "matrix", target: "other" } }, event.text), undefined);
      const id = update.meta.deliveryId!;
      attempts.push(id);
      if (!delivered.has(id)) delivered.set(id, update.text);
      if (interrupt) { interrupt = false; throw Error("interrupted acknowledgement"); }
    }, error => { throw error; });
  let tool!: PluginTool;
  await dispatchProgressPlugin(() => dispatcher).activate({ registerTool: (value: PluginTool) => { tool = value; } } as PluginApi);
  await assert.rejects(tool.execute({ text: finding }, { sessionKey: "parent" }), /current worker claim/);
  // Record before a flush so the exact pending event can be checked after reload.
  assert.equal(await store.workerProgress(task.id, token, finding), true);
  await assert.rejects(dispatcher.flushEvents(), /interrupted acknowledgement/);
  const reloaded = new ExecutionStore(file);
  await reloaded.load();
  assert.equal(`dispatch-event:${reloaded.events().find(event => event.checkpointProgress)?.id}`, attempts[0]);
  assert.equal(await reloaded.workerProgress(task.id, token, ` ${finding.replaceAll(" ", "  ")} `), false);
  assert.match(String(await tool.execute({ text: wait }, { sessionKey })), /recorded for delivery/);
  await dispatcher.flushEvents();
  assert.equal(attempts[0], attempts[1]);
  assert.deepEqual([...delivered.values()], [finding, wait]);
  assert.equal(store.list()[0].checkpoint, "strategy state");
  assert.equal(store.list()[0].status, "running");
});
