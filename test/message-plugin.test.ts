import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { messagePlugin } from "../src/message-plugin.js";
import { PluginHost } from "../src/plugins.js";
import { capabilityContext } from "../src/capability-context.js";
import { workflowTools } from "../src/workflow-tools.js";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-message-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let calls = 0;
  const gateways = { messagingCapabilities: () => [{ gateway: "slack", messaging: {
    text: true, connected: true, destinationFormat: "conversation ID" } }],
    destinations: async () => ({ destinations: [{ target: "C1", name: "channel" }] }),
    sendMessage: async (..._args: unknown[]) => { calls++; } };
  const open = async () => {
    const host = new PluginHost();
    await host.load([messagePlugin(home, gateways)], { home, cwd: home, agent: "test" }, []);
    return host.tools.get("plugin_message")!;
  };
  return { home, gateways, open, get calls() { return calls; } };
}
const send = { action: "send", gateway: "slack", target: "C1", text: "authorized message", requestId: "request-1" };

test("generic messaging is discoverable, explicit nonempty tool selections include it, empty still disables it", async t => {
  const f = await fixture(t), tool = await f.open();
  const info = JSON.parse(await tool.execute({ action: "status" }, { sessionKey: "main" }));
  assert.equal(info.gateways[0].gateway, "slack");
  assert.deepEqual(JSON.parse(await tool.execute({ action: "destinations", gateway: "slack" }, { sessionKey: "main" })).destinations, [{ target: "C1", name: "channel" }]);
  assert.ok(workflowTools(["read"], false, false)?.includes("plugin_message"));
  assert.deepEqual(workflowTools([], false, false), []);
  const text = capabilityContext({ revision: 1, sessionKey: "main", registeredTools: ["plugin_message"], selectedTools: undefined,
    dispatcherEnabled: false, dispatcherReady: false, reviewInstructions: "", messagingGateways: f.gateways.messagingCapabilities() });
  assert.match(text, /plugin_message send/); assert.match(text, /"gateway":"slack"/);
  assert.doesNotMatch(text, /SLACK_BOT_TOKEN|private-bot/); // no credential values in host facts
  const hidden = capabilityContext({ revision: 1, sessionKey: "main", registeredTools: ["plugin_message"], selectedTools: [],
    dispatcherEnabled: false, dispatcherReady: false, reviewInstructions: "", messagingGateways: f.gateways.messagingCapabilities() });
  assert.match(hidden, /native messaging tool is not exposed/);
  assert.doesNotMatch(hidden, /To send an operator-authorized message use plugin_message send/);
});

test("one authorized send has a durable receipt; identical retries survive service recreation without replay", async t => {
  const f = await fixture(t), tool = await f.open();
  const first = JSON.parse(await tool.execute(send, { sessionKey: "main" }));
  assert.equal(first.status, "delivered"); assert.equal(f.calls, 1);
  const reopened = await f.open();
  assert.deepEqual(JSON.parse(await reopened.execute(send, { sessionKey: "main" })), first);
  assert.equal(f.calls, 1);
  await assert.rejects(reopened.execute({ ...send, text: "different" }, { sessionKey: "main" }), /different message/);
  assert.equal(JSON.parse(await reopened.execute({ action: "receipt", requestId: "request-1" }, { sessionKey: "main" })).status, "delivered");
  await assert.rejects(reopened.execute({ action: "receipt", requestId: "request-1" }, { sessionKey: "other" }), /Unknown/);
  const raw = await readFile(path.join(f.home, "message-receipts", (await readdir(path.join(f.home, "message-receipts")))[0]), "utf8");
  // The operator must be able to read what was sent in their name; the model gets no copy back.
  assert.equal(JSON.parse(raw).text, send.text); assert.equal(JSON.parse(raw).session, "main");
  assert.ok(!("text" in first) && !("session" in first));
});

test("a file send never reveals the origin-scoped attachment to the model", async t => {
  const f = await fixture(t);
  f.gateways.messagingCapabilities = () => [{ gateway: "slack", messaging: {
    text: true, connected: true, destinationFormat: "conversation ID", files: true } }];
  const workspace = path.join(f.home, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, "result.pdf"), "binary-bytes");
  const tool = await f.open();
  const fileSend = { action: "send", gateway: "slack", target: "C1", text: "see attachment",
    file: { path: "result.pdf", name: "result.pdf" }, requestId: "file-request-1" };
  const first = JSON.parse(await tool.execute(fileSend, { sessionKey: "chat-a", cwd: workspace }));
  assert.equal(first.status, "delivered");
  assert.ok(first.attachment && !("sessionKey" in first.attachment));
  assert.doesNotMatch(JSON.stringify(first), /chat-a|"session"|see attachment/);
  // A retry on a recreated host must not relearn the origin either.
  const retried = JSON.parse(await (await f.open()).execute(fileSend, { sessionKey: "chat-a", cwd: workspace }));
  assert.deepEqual(retried, first);
  const receiptTool = await f.open();
  assert.doesNotMatch(await receiptTool.execute({ action: "receipt", requestId: "file-request-1" },
    { sessionKey: "chat-a", cwd: workspace }), /chat-a|"session"|see attachment/);
  assert.equal(f.calls, 1);
});

test("concurrent identical retries make only one transport attempt", async t => {
  const f = await fixture(t), tool = await f.open();
  const receipts = await Promise.all(Array.from({ length: 8 }, () => tool.execute(send, { sessionKey: "main" })));
  assert.equal(new Set(receipts).size, 1); assert.equal(f.calls, 1);
});

test("only a delivery-bound pre-dispatch failure is not_sent, durable and redacted", async t => {
  const f = await fixture(t), tool = await f.open(); let calls = 0;
  const id = "message:" + createHash("sha256").update(JSON.stringify(["main", send.requestId,
    { channel: send.gateway, target: send.target }, send.text])).digest("hex");
  f.gateways.sendMessage = async () => {
    calls++;
    throw Object.assign(Error("private"), { code: "unverified_target", [Symbol.for("hayate.message.notSent.v1")]: id });
  };
  const receipt = JSON.parse(await tool.execute(send, { sessionKey: "main" }));
  assert.equal(receipt.status, "not_sent"); assert.equal(receipt.reason, "unverified_target");
  assert.doesNotMatch(JSON.stringify(receipt), /private/);
  assert.deepEqual(JSON.parse(await (await f.open()).execute(send, { sessionKey: "main" })), receipt);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(await tool.execute({ ...send, requestId: "another" }, { sessionKey: "main" })).status, "uncertain");
});

test("unknown external effect is retained as uncertain and never automatically replayed", async t => {
  const f = await fixture(t), tool = await f.open(); let calls = 0;
  f.gateways.sendMessage = async () => { calls++; throw Error("secret provider detail"); };
  const receipt = JSON.parse(await tool.execute(send, { sessionKey: "main" }));
  assert.equal(receipt.status, "uncertain"); assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(receipt), /secret/);
  await (await f.open()).execute(send, { sessionKey: "main" }); assert.equal(calls, 1);
});

test("aborted and malformed sends cannot reach the transport", async t => {
  const f = await fixture(t), tool = await f.open();
  const abort = new AbortController(); abort.abort();
  await assert.rejects(tool.execute(send, { sessionKey: "main", signal: abort.signal }));
  for (const input of [{ ...send, requestId: "" }, { ...send, text: "" }, { ...send, gateway: "../bad" }])
    await assert.rejects(tool.execute(input, { sessionKey: "main" }));
  assert.equal(f.calls, 0);
});

test("the wording is durable before the transport runs and listed newest first with its origin chat", async t => {
  const f = await fixture(t), host = new PluginHost();
  await host.load([messagePlugin(f.home, f.gateways)], { home: f.home, cwd: f.home, agent: "test" }, []);
  const tool = host.tools.get("plugin_message")!, directory = path.join(f.home, "message-receipts");
  const outbound = host.services.get("outbound-messages")!.implementation as { list(input?: object): Promise<any> };
  assert.deepEqual(await outbound.list(), { messages: [], hasOlder: false, total: 0, unreadable: 0 });
  let during: any;
  f.gateways.sendMessage = async () => { during = JSON.parse(await readFile(path.join(directory, (await readdir(directory))[0]), "utf8")); };
  await tool.execute(send, { sessionKey: "chat-a" });
  assert.equal(during.text, send.text); assert.equal(during.status, "sending");
  f.gateways.sendMessage = async () => { throw Error("lost"); };
  await new Promise(resolve => setTimeout(resolve, 5));
  await tool.execute({ ...send, text: "second", requestId: "request-2" }, { sessionKey: "chat-b" });
  const page = await outbound.list({ limit: 1 });
  assert.deepEqual(page.messages.map((m: any) => [m.text, m.session, m.status]), [["second", "chat-b", "uncertain"]]);
  assert.equal(page.hasOlder, true); assert.ok(!("fingerprint" in page.messages[0]));
  const older = await outbound.list({ before: page.messages[0] });
  assert.deepEqual(older.messages.map((m: any) => [m.text, m.session, m.status]), [[send.text, "chat-a", "delivered"]]);
  assert.equal(older.hasOlder, false);
});

test("the recipient name reported by the adapter is kept for the operator, also when the send stays unconfirmed", async t => {
  const f = await fixture(t), tool = await f.open(), directory = path.join(f.home, "message-receipts");
  f.gateways.sendMessage = async (...args: unknown[]) => { (args[6] as (name: string) => void)(" Dana Example "); throw Error("lost"); };
  const receipt = JSON.parse(await tool.execute(send, { sessionKey: "main" }));
  assert.equal(receipt.status, "uncertain"); assert.ok(!("targetLabel" in receipt));
  assert.equal(JSON.parse(await readFile(path.join(directory, (await readdir(directory))[0]), "utf8")).targetLabel, "Dana Example");
});
