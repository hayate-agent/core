import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CommandContext, installCommands } from "../src/commands.js";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { PluginHost } from "../src/plugins.js";
import { taskLifecyclePlugin } from "../src/task-lifecycle-plugin.js";
import { isOperatorActor, isOperatorInput } from "../src/operator-identity.js";
import { SudoSessions, SudoStore } from "../src/sudo.js";
import type { Address, Channel, Inbound } from "../src/types.js";
import { FakeRuntime } from "./fakes.js";

test("operator identity rests on the host ingress stamp, not on channel or sender names", () => {
  const at = (channel: string, sender?: string, stamped = false) => ({ source: "channel" as const, replyTo: { channel, target: "t" }, sender, ...(stamped ? { operatorSurface: true as const } : {}) });
  assert.equal(isOperatorInput(at("webui", "webui:local", true), []), true);
  assert.equal(isOperatorInput(at("console"), []), true);
  assert.equal(isOperatorInput(at("webui", "webui:local"), []), false, "names alone grant nothing");
  assert.equal(isOperatorInput(at("workspaces", "operator"), []), false);
  assert.equal(isOperatorInput({ ...at("webui", "webui:local", true), source: "api" as const }, []), false);
  assert.equal(isOperatorInput(at("matrix", "@owner:x"), ["@owner:x"]), true);
  const declared = (channel: string) => channel === "webui" ? "webui:local" : undefined;
  assert.equal(isOperatorActor("webui:webui:local", [], declared), true);
  assert.equal(isOperatorActor("workspaces:operator", [], declared), false);
  assert.equal(isOperatorActor("matrix:@owner:x", ["@owner:x"], declared), true);
});

class NamedChannel implements Channel {
  sent: Array<{ to: Address; text: string }> = [];
  deliver?: (input: Inbound) => Promise<void>;
  constructor(readonly name: string, readonly operatorSender?: string) {}
  async start(deliver: (input: Inbound) => Promise<void>) { this.deliver = deliver; }
  async send(to: Address, text: string) { this.sent.push({ to, text }); }
  async stop() {}
}

test("WebUI operator: admin commands work; with sudo configured core commands still need /sudo", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webui-op-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SudoStore(dir, {});
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {} });
  harness.onStateChange = async () => {};
  // The WebUI declares its authenticated operator sender; an unrelated adapter reuses the workspace name.
  const webui = new NamedChannel("webui", "webui:local"), impostor = new NamedChannel("workspaces"), matrix = new NamedChannel("matrix");
  harness.addChannel(webui); harness.addChannel(impostor); harness.addChannel(matrix);
  await harness.start();
  const approvals = { mode: "manual" as "off" | "manual", tools: [] as string[] };
  const ctx: CommandContext = { harness, approvals, skills: () => [], reloadSkills: async () => {},
    personality: { current: undefined, available: async () => [], set: async () => {} },
    admins: ["@owner:x"], agent: "agent", restart: async () => {}, openAdmin: false,
    sudo: { sessions: new SudoSessions(store), configured: () => store.configured(), timezone: "UTC" } };
  installCommands(ctx);
  t.after(() => harness.stop(1000));
  let n = 0;
  const send = async (ch: NamedChannel, sender: string, text: string) => {
    ch.sent.length = 0;
    const input: Inbound = { source: "channel", sessionKey: `${ch.name}:c1`, sender, text, id: `$w${n++}`, replyTo: { channel: ch.name, target: "c1" } };
    await ch.deliver!({ ...input, operatorSurface: true } as Inbound); await harness.drained(); // adapters cannot self-stamp
    return ch.sent.map(m => m.text).join("\n");
  };
  assert.match(await send(webui, "webui:local", "/yolo on"), /YOLO on/, "WebUI operator holds operator rights (sudo unconfigured)");
  assert.equal(approvals.mode, "off");
  assert.doesNotMatch(await send(matrix, "operator", "/yolo off"), /YOLO off/, "forged principal on a messenger is refused");
  assert.doesNotMatch(await send(impostor, "operator", "/yolo off"), /YOLO off/, "an unrelated channel named workspaces gains nothing");
  assert.doesNotMatch(await send(webui, "someone", "/yolo off"), /YOLO off/, "other senders on the WebUI channel are not the operator");
  assert.equal(approvals.mode, "off");
  await store.issue();
  assert.match(await send(webui, "webui:local", "/yolo off"), /\/sudo/, "superadmin still needs /sudo once configured");
  assert.equal(approvals.mode, "off");
});

test("/orders through real ingress: the WebUI chat lists its own orders, a messenger lists all", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webui-orders-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const executionStore = new ExecutionStore(path.join(dir, "executions.json")); await executionStore.load();
  const mine = await executionStore.enrollTask("webui:c1", "a", "Order from this chat", "a", "operator");
  const other = await executionStore.enrollTask("webui:c9", "b", "Order from another chat", "b", "operator");
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {}, executionStore, taskLifecycle: { enabled: true } });
  harness.onStateChange = async () => {};
  const webui = new NamedChannel("webui", "webui:local"), matrix = new NamedChannel("matrix");
  harness.addChannel(webui); harness.addChannel(matrix);
  const plugins = new PluginHost(); await plugins.load([], { agent: "test", home: dir, cwd: dir }, [], [], [taskLifecyclePlugin(harness, async () => true)]);
  installCommands({ harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
    admins: ["@owner:x"], agent: "agent", restart: async () => {}, openAdmin: false, pluginCommands: plugins.commands } as CommandContext);
  await harness.start(); t.after(() => harness.stop(1000));
  let n = 0;
  const send = async (ch: NamedChannel, sender: string, text: string) => {
    ch.sent.length = 0;
    await ch.deliver!({ source: "channel", sessionKey: `${ch.name}:c1`, sender, text, id: `$o${n++}`, replyTo: { channel: ch.name, target: "c1" } });
    await harness.drained(); return ch.sent.map(m => m.text).join("\n");
  };
  const states: string[] = [];
  Object.assign(webui, { commandStatus: (_to: unknown, row: {state: string}) => states.push(row.state) });
  await send(webui, "webui:local", "/version");
  assert.deepEqual(states, ["running", "completed"]);
  states.length = 0;
  const own = await send(webui, "webui:local", "/orders");
  assert.deepEqual(states, ["running", "completed"]);
  assert.match(own, new RegExp(mine.id)); assert.doesNotMatch(own, new RegExp(other.id), "another chat's order is not listed");
  assert.match(await send(webui, "webui:local", "/orders all"), new RegExp(other.id));
  const all = await send(matrix, "@owner:x", "/orders");
  assert.match(all, new RegExp(mine.id)); assert.match(all, new RegExp(other.id), "messengers list every order");
});
