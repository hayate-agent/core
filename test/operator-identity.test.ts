import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CommandContext, installCommands } from "../src/commands.js";
import { Harness } from "../src/harness.js";
import { isOperatorActor, isOperatorInput } from "../src/operator-identity.js";
import { SudoSessions, SudoStore } from "../src/sudo.js";
import type { Address, Channel, Inbound } from "../src/types.js";
import { FakeRuntime } from "./fakes.js";

test("WebUI and workspace operators are recognized; forged senders on other channels are not", () => {
  const at = (channel: string, sender?: string) => ({ replyTo: { channel, target: "t" }, sender });
  assert.equal(isOperatorInput(at("webui", "webui:local"), []), true);
  assert.equal(isOperatorInput(at("workspaces", "operator"), []), true);
  assert.equal(isOperatorInput(at("console"), []), true);
  // A messenger user naming itself like the WebUI principal gains nothing.
  assert.equal(isOperatorInput(at("matrix", "operator"), []), false);
  assert.equal(isOperatorInput(at("matrix", "webui:local"), []), false);
  assert.equal(isOperatorInput(at("websocket", "operator"), []), false);
  assert.equal(isOperatorInput(at("webui", "someone"), []), false);
  assert.equal(isOperatorInput(at("matrix", "@owner:x"), ["@owner:x"]), true);
  assert.equal(isOperatorActor("webui:webui:local", []), true);
  assert.equal(isOperatorActor("workspaces:operator", []), true);
  assert.equal(isOperatorActor("matrix:operator", []), false);
  assert.equal(isOperatorActor("matrix:@owner:x", ["@owner:x"]), true);
});

class NamedChannel implements Channel {
  sent: Array<{ to: Address; text: string }> = [];
  constructor(readonly name: string) {}
  async start() {}
  async send(to: Address, text: string) { this.sent.push({ to, text }); }
  async stop() {}
}

test("WebUI operator: admin commands work; with sudo configured core commands still need /sudo", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webui-op-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SudoStore(dir, {});
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {} });
  harness.onStateChange = async () => {};
  const webui = new NamedChannel("webui"), matrix = new NamedChannel("matrix");
  harness.addChannel(webui); harness.addChannel(matrix);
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
    await harness.accept(input); await harness.drained();
    return ch.sent.map(m => m.text).join("\n");
  };
  assert.match(await send(webui, "webui:local", "/yolo on"), /YOLO on/, "WebUI operator holds operator rights (sudo unconfigured)");
  assert.equal(approvals.mode, "off");
  assert.doesNotMatch(await send(matrix, "operator", "/yolo off"), /YOLO off/, "forged principal on a messenger is refused");
  assert.equal(approvals.mode, "off");
  await store.issue();
  assert.match(await send(webui, "webui:local", "/yolo off"), /\/sudo/, "superadmin still needs /sudo once configured");
  assert.equal(approvals.mode, "off");
});
