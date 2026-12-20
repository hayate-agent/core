import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PluginHost } from "../src/plugins.js";
import { Harness } from "../src/harness.js";
import { installCommands } from "../src/commands.js";
import { FakeRuntime, MemoryChannel } from "./fakes.js";

async function fixture(body: string, run: (host: PluginHost) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "harness-channel-"));
  const host = new PluginHost();
  try {
    await writeFile(path.join(home, "channel.mjs"), `export default {apiVersion:1,activate(api){${body}}}`);
    await host.load(["channel.mjs"], { home, cwd: home, agent: "fixture" }, []);
    await run(host);
  } finally { await host.stop(); await rm(home, { recursive: true, force: true }); }
}

const transport = `api.registerChannel({name:'remote',
  async start(deliver){globalThis.testPluginDeliver=deliver},
  async send(to,text){globalThis.testPluginReplies.push({to,text})},
  async stop(){globalThis.testPluginStopped=true}
});`;

test("plugin channel preserves explicit delivery modes and rejects invalid ones", async () => {
  await fixture(transport, async (host) => {
    const inputs: any[] = [];
    await host.channels.get("remote")!.start(async input => { inputs.push(input); }, undefined as any);
    const deliver = (globalThis as any).testPluginDeliver;
    for (const deliveryMode of ["steer", "followUp", "idle"]) {
      await deliver({ session: "chat", target: "chat", text: "/literal", deliveryMode });
      assert.equal(inputs.at(-1).deliveryMode, deliveryMode);
      assert.equal(inputs.at(-1).text, "/literal");
    }
    await deliver({ session: "chat", target: "chat", text: "default" });
    assert.equal(inputs.at(-1).deliveryMode, undefined);
    await assert.rejects(deliver({ session: "chat", target: "chat", text: "bad", deliveryMode: "other" }), /Invalid delivery mode/);
    assert.equal(inputs.length, 4);
  });
});

test("plugin channel routes through Harness, namespaces inputs and preserves admin checks", async () => {
  (globalThis as any).testPluginReplies = [];
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60000, log: () => {} });
  try {
    await fixture(transport, async (host) => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      installCommands({ harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
        personality: { current: undefined, available: async () => [], set: async () => {} },
        admins: [], openAdmin: false, agent: "fixture", restart: async () => {} });
      await harness.start();
      const deliver = (globalThis as any).testPluginDeliver;
      // Extra raw fields from a transport cannot impersonate the local console/API.
      await deliver({ session: 'local', target: 'room', text: '/pause', source:'api', replyTo:{channel:'console'}, sessionKey:'console:local' });
      assert.match((globalThis as any).testPluginReplies.at(-1).text, /admin only/);
      await deliver({ session: 'local', target: 'room', text: 'hello', id: 'id1' });
      await harness.drained();
      const reply = (globalThis as any).testPluginReplies.at(-1);
      assert.equal(reply.to.channel, 'remote');
      assert.equal(reply.to.target, 'room');
      assert.equal(reply.text, 'echo: hello');
      assert.ok(harness.state('plugin:remote:local'));
      const count = (globalThis as any).testPluginReplies.length;
      await deliver({ session: 'local', target: 'room', text: 'hello', id: 'id1' });
      await harness.drained();
      assert.equal((globalThis as any).testPluginReplies.length, count);
      await assert.rejects(deliver({session: '', target:'room', text:'bad'}), /Invalid message/);
      await harness.stop(1000);
      assert.equal((globalThis as any).testPluginStopped, true);
    });
  } finally {
    await harness.stop(0);
    for (const key of ['testPluginReplies','testPluginDeliver','testPluginStopped']) delete (globalThis as any)[key];
  }
});

test('plugin channels preserve attachment references without trusting transport routing', async () => {
 try {
  await fixture(transport, async host => {
   const channel = host.channels.get('remote')!;
   let received: any;
   await channel.start(async input => { received = input; });
   const reference = { sessionKey: 'plugin:remote:local', sha256: 'a'.repeat(64), size: 8, name: 'image.png' };
   await (globalThis as any).testPluginDeliver({ session: 'local', target: 'room', text: '', attachments: [reference], sessionKey: 'forged' });
   assert.equal(received.sessionKey, 'plugin:remote:local');
   assert.deepEqual(received.attachments, [reference]);
   reference.name = 'changed';
   assert.equal(received.attachments[0].name, 'image.png', 'host input is detached from plugin mutations');
  });
 } finally { for (const key of ['testPluginReplies','testPluginDeliver','testPluginStopped']) delete (globalThis as any)[key]; }
});

test("plugin channels reject non-string names at startup", async () => {
  for (const name of ['undefined', 'null', "{toString(){return 'remote'}}"]) {
    await assert.rejects(fixture(transport.replace("name:'remote'", `name:${name}`), async () => {}), /Invalid plugin channel/);
  }
});

test("plugin channels cannot claim trusted or existing transport names", async () => {
  await assert.rejects(fixture(transport.replace("name:'remote'", "name:'console'"), async () => {}), /Channel conflict/);
  await assert.rejects(fixture(transport + transport, async () => {}), /Channel conflict/);
});

test("a plugin channel's original send time reaches the input only as a plausible number", async () => {
  await fixture(transport, async (host) => {
    const channel = [...host.channels.values()][0];
    const seen: Array<number | undefined> = [];
    await channel.start(async input => { seen.push(input.sentAt); });
    const deliver = (globalThis as any).testPluginDeliver;
    for (const sentAt of [1764539400000, "1764539400000", -5, 1.5, undefined])
      await deliver({ session: "s", target: "t", text: "x", ...(sentAt !== undefined ? { sentAt } : {}) });
    assert.deepEqual(seen, [1764539400000, undefined, undefined, undefined, undefined]);
  });
});

const literalTransport = `api.registerChannel({name:'clients', literalInput:true, operatorSender:'operator',
  async start(deliver, control){globalThis.testPluginDeliver=deliver; globalThis.testPluginControl=control},
  async send(to,text,meta){globalThis.testPluginReplies.push({to,text,meta})},
  async stop(){}
});`;

test("a literal-input channel (external clients) never runs commands, is never the operator, and cancels only its own inputs", async () => {
  (globalThis as any).testPluginReplies = [];
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60000, log: () => {} });
  const { isOperatorInput } = await import("../src/operator-identity.js");
  try {
    await fixture(literalTransport, async (host) => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      const operatorInputs: boolean[] = [];
      installCommands({ harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
        personality: { current: undefined, available: async () => [], set: async () => {} },
        admins: ["operator"], openAdmin: true, agent: "fixture", restart: async () => {} });
      const original = harness.accept.bind(harness);
      (harness as any).accept = async (input: any) => { operatorInputs.push(isOperatorInput(input, ["operator"])); return original(input); };
      await harness.start();
      const deliver = (globalThis as any).testPluginDeliver, control = (globalThis as any).testPluginControl;
      // Even naming the operator sender and a slash command, a literal channel's text is an ordinary turn.
      await deliver({ session: "c1", target: "run-1", text: "/pause", sender: "operator", id: "run-1" });
      await harness.drained();
      assert.equal(harness.paused, false, "the command did not run");
      assert.equal((globalThis as any).testPluginReplies.at(-1).text, "echo: /pause");
      assert.equal((globalThis as any).testPluginReplies.at(-1).meta.finalReply, true);
      assert.equal((globalThis as any).testPluginReplies.at(-1).meta.finalReplyInputId, 'plugin:clients:run-1');
      await harness.deliver({ channel: 'clients', target: 'run-1' }, 'internal detail', { presentation: 'progress' });
      assert.equal((globalThis as any).testPluginReplies.at(-1).meta.finalReply, undefined);
      assert.equal((globalThis as any).testPluginReplies.at(-1).meta.finalReplyInputId, undefined);
      await deliver({ session: "c1", target: "run-2", text: "weiter", sender: "operator", id: "run-2" });
      await harness.drained();
      assert.equal((globalThis as any).testPluginReplies.at(-1).text, "echo: weiter", "a budget phrase is a literal turn too");
      assert.deepEqual(operatorInputs, [false, false]);
      assert.equal(control.finalReplies, 1);
      runtime.answer = () => 'NO_REPLY';
      await deliver({ session: 'c1', target: 'silent', text: 'silent turn', id: 'silent' });
      await harness.drained();
      const silent = (globalThis as any).testPluginReplies.filter((event: any) => event.to.target === 'silent');
      assert.equal(silent.length, 1);
      assert.equal(silent[0].text, '');
      assert.equal(silent[0].meta.finalReply, true);
      // Cancel: own running input, then foreign/unknown ids are refused.
      const session = () => runtime.sessions.get("plugin:clients:c1")!;
      session().hold();
      await deliver({ session: "c1", target: "run-3", text: "long", id: "run-3" });
      while (!harness.state("plugin:clients:c1").running) await new Promise(r => setImmediate(r));
      assert.equal(await control.cancel("c1", "run-4"), false, "unknown input");
      assert.equal(await control.cancel("other", "run-3"), false, "other session");
      assert.equal(await control.cancel("c1", "run-3"), "running");
      await harness.drained();
      const last = (globalThis as any).testPluginReplies.at(-1);
      assert.equal(last.to.target, "run-3"); assert.equal(last.meta?.outcome, "cancelled");
    });
  } finally {
    await harness.stop(0);
    for (const key of ['testPluginReplies','testPluginDeliver','testPluginStopped','testPluginControl']) delete (globalThis as any)[key];
  }
});

test("a channel's cancel control cannot address another channel's input in the same session", async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60000, log: () => {} });
  try {
    await fixture(literalTransport, async (host) => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      const mem = new MemoryChannel(); harness.addChannel(mem);
      await harness.start();
      const control = (globalThis as any).testPluginControl;
      runtime.answer = t => `echo: ${t}`;
      await harness.accept({ sessionKey: "plugin:clients:c1", text: "foreign", source: "channel", id: "plugin:clients:x1", replyTo: { channel: "mem", target: "r" } });
      assert.equal(await control.cancel("c1", "x1"), false);
      await harness.drained();
    });
  } finally { await harness.stop(0); delete (globalThis as any).testPluginControl; delete (globalThis as any).testPluginDeliver; }
});

test("literal client requests stay separate turns under steer and interrupt busy modes", async () => {
  for (const busyMode of ["steer", "interrupt"] as const) {
    (globalThis as any).testPluginReplies = [];
    const runtime = new FakeRuntime();
    const harness = new Harness({ runtime, tickMs: 60000, log: () => {}, busyMode });
    try {
      await fixture(literalTransport, async (host) => {
        for (const channel of host.channels.values()) harness.addChannel(channel);
        await harness.start();
        const deliver = (globalThis as any).testPluginDeliver, control = (globalThis as any).testPluginControl;
        await harness.sessionFor("plugin:clients:c1");
        const release = runtime.sessions.get("plugin:clients:c1")!.hold();
        await deliver({ session: "c1", target: "a", text: "first", id: "a" });
        while (!harness.state("plugin:clients:c1").running) await new Promise(r => setImmediate(r));
        await deliver({ session: "c1", target: "b", text: "second", id: "b" });
        const session = runtime.sessions.get("plugin:clients:c1")!;
        assert.deepEqual(session.steered, [], `${busyMode}: not steered into the running request`);
        assert.equal(session.aborted, 0, `${busyMode}: the running request is not interrupted`);
        assert.equal(await control.cancel("c1", "b"), "queued", `${busyMode}: the second request is its own cancel target`);
        release();
        await harness.drained();
        const replies = (globalThis as any).testPluginReplies.map((r: any) => [r.to.target, r.text]);
        assert.deepEqual(replies.filter(([target]: string[]) => target === "a"), [["a", "echo: first"]]);
      });
    } finally { await harness.stop(0); for (const key of ['testPluginReplies','testPluginDeliver','testPluginControl']) delete (globalThis as any)[key]; }
  }
});

test("an explicit MCP steer can only join its exact running turn and returns through its own receipt", async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60000, log: () => {} });
  const session = `oauth-${"a".repeat(64)}:chat-12345678-1234-4234-8234-123456789abc`;
  const key = `plugin:mcp:${session}`;
  const steer = { session, target: "steer", id: "steer", thread: "initial", deliveryMode: "steer", text: "narrow scope" };
  (globalThis as any).testPluginReplies = [];
  try {
    await fixture(literalTransport.replace("name:'clients'", "name:'mcp'"), async host => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      await harness.start();
      const deliver = (globalThis as any).testPluginDeliver;
      assert.equal((globalThis as any).testPluginControl.mcpConversationSessions, 1);
      await assert.rejects(deliver({ ...steer, id: "idle" }), { code: "PRE_DELIVERY_REJECTED" });
      await harness.sessionFor(key);
      const fake = runtime.sessions.get(key)!;
      const release = fake.hold();
      try {
        await deliver({ session, target: "initial", text: "first", id: "initial" });
        while (!harness.state(key).prompting) await new Promise(resolve => setImmediate(resolve));
        await assert.rejects(deliver({ ...steer, id: "wrong", thread: "other" }), { code: "PRE_DELIVERY_REJECTED" });
        await deliver(steer);
        assert.deepEqual(fake.steered, ["narrow scope"]);
      } finally { release(); }
      await harness.drained();
      const replies = (globalThis as any).testPluginReplies.map((r: any) => [r.to.target, r.text]);
      assert.deepEqual(replies.sort(), [["initial", "echo: first"], ["steer", "echo: first"]]);
    });
  } finally { await harness.stop(0); for (const key of ['testPluginReplies','testPluginDeliver','testPluginControl']) delete (globalThis as any)[key]; }
});

test("cancel ownership binds to the exact input cancel would select, also for colliding ids", async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60000, log: () => {} });
  try {
    await fixture(literalTransport, async (host) => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      const mem = new MemoryChannel(); harness.addChannel(mem);
      await harness.start();
      const control = (globalThis as any).testPluginControl, deliver = (globalThis as any).testPluginDeliver;
      await harness.sessionFor("plugin:clients:c1");
      const release = runtime.sessions.get("plugin:clients:c1")!.hold();
      // A foreign input runs; this channel's own input is queued behind it. Then both carry the same
      // id (ids are transport-supplied; a collision must never let one channel cancel the other).
      await harness.accept({ sessionKey: "plugin:clients:c1", text: "foreign", source: "channel", id: "mem:foreign", replyTo: { channel: "mem", target: "r" } });
      while (!harness.state("plugin:clients:c1").running) await new Promise(r => setImmediate(r));
      await deliver({ session: "c1", target: "own", text: "own", id: "dup" });
      const state = harness.state("plugin:clients:c1");
      assert.equal(state.queue.at(-1)!.id, "plugin:clients:dup");
      state.current!.id = "plugin:clients:dup";
      assert.equal(await control.cancel("c1", "dup"), false, "the selected (running) input is foreign");
      assert.equal(runtime.sessions.get("plugin:clients:c1")!.aborted, 0, "the foreign running input was not aborted");
      assert.equal(state.queue.length, 1, "the queued own input was not touched either");
      release();
    });
  } finally { await harness.stop(0); delete (globalThis as any).testPluginControl; delete (globalThis as any).testPluginDeliver; delete (globalThis as any).testPluginReplies; }
});

const mixedTransport = `api.registerChannel({name:'mixed', operatorSender:'operator',
  literalInputFor(m){ if (m.text === 'boom') throw new Error('x'); return m.sender === 'external'; },
  async start(deliver){globalThis.testPluginDeliver=deliver},
  async send(to,text){globalThis.testPluginReplies.push({to,text})},
  async stop(){}
});`;

test("a trusted per-message literal decision keeps external text literal while the normal command path and session stay unchanged", async () => {
  (globalThis as any).testPluginReplies = [];
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60000, log: () => {} });
  const { isOperatorInput } = await import("../src/operator-identity.js");
  try {
    await fixture(mixedTransport, async (host) => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      installCommands({ harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
        personality: { current: undefined, available: async () => [], set: async () => {} },
        admins: ["operator"], openAdmin: true, agent: "fixture", restart: async () => {} });
      const seen: { literal?: true; op: boolean; sessionKey?: string; reply?: string }[] = [];
      const original = harness.accept.bind(harness);
      (harness as any).accept = async (input: any) => {
        seen.push({ literal: input.literal, op: isOperatorInput(input, ["operator"]), sessionKey: input.sessionKey, reply: input.replyTo?.target });
        return original(input);
      };
      await harness.start();
      const deliver = (globalThis as any).testPluginDeliver;
      await deliver({ session: "c1", target: "chat", text: "/pause", sender: "external", id: "a" });
      await harness.drained();
      assert.equal(harness.paused, false, "external slash text has no command effect");
      assert.equal((globalThis as any).testPluginReplies.at(-1).text, "echo: /pause");
      await deliver({ session: "c1", target: "chat", text: "boom", sender: "operator", id: "b" });
      await harness.drained();
      assert.equal((globalThis as any).testPluginReplies.at(-1).text, "echo: boom", "a throwing decision fails closed");
      await deliver({ session: "c1", target: "chat", text: "/pause", sender: "operator", id: "c" });
      await harness.drained();
      assert.equal(harness.paused, true, "the normal operator command path remains");
      assert.deepEqual(seen.map(s => [s.literal, s.op]), [[true, false], [true, false], [undefined, true]]);
      assert.equal(new Set(seen.map(s => s.sessionKey)).size, 1, "same session id for both inputs");
      assert.equal(seen[0].sessionKey, "plugin:mixed:c1");
      assert.deepEqual(seen.map(s => s.reply), ["chat", "chat", "chat"]);
    });
  } finally { await harness.stop(0); }
});

test("external budget text through the per-message literal decision stays a literal turn without operator stamp", async () => {
  (globalThis as any).testPluginReplies = [];
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60000, log: () => {} });
  const { isOperatorInput } = await import("../src/operator-identity.js");
  try {
    await fixture(mixedTransport, async (host) => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      installCommands({ harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
        personality: { current: undefined, available: async () => [], set: async () => {} },
        admins: ["operator"], openAdmin: true, agent: "fixture", restart: async () => {} });
      const seen: { literal?: true; op: boolean; sessionKey?: string; reply?: string; text: string }[] = [];
      const original = harness.accept.bind(harness);
      (harness as any).accept = async (input: any) => {
        seen.push({ literal: input.literal, op: isOperatorInput(input, ["operator"]), sessionKey: input.sessionKey, reply: input.replyTo?.target, text: input.text });
        return original(input);
      };
      await harness.start();
      const deliver = (globalThis as any).testPluginDeliver;
      await deliver({ session: "c1", target: "chat", text: "weiter", sender: "external", id: "w1" });
      await harness.drained();
      assert.equal((globalThis as any).testPluginReplies.at(-1).text, "echo: weiter", "external budget phrase is an ordinary turn");
      await deliver({ session: "c1", target: "chat", text: "/pause", sender: "operator", id: "w2" });
      await harness.drained();
      assert.equal(harness.paused, true, "the operator command path on the same channel remains");
      assert.deepEqual(seen.map(s => [s.text, s.literal, s.op]), [["weiter", true, false], ["/pause", undefined, true]]);
      assert.equal(new Set(seen.map(s => s.sessionKey)).size, 1, "same session id");
      assert.equal(seen[0].sessionKey, "plugin:mixed:c1");
      assert.deepEqual(seen.map(s => s.reply), ["chat", "chat"]);
    });
  } finally { await harness.stop(0); }
});

test("a fixed literalInput wins over a per-message decision that says not literal", async () => {
  (globalThis as any).testPluginReplies = [];
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60000, log: () => {} });
  try {
    await fixture(literalTransport.replace("literalInput:true,", "literalInput:true, literalInputFor(){ return false; },"), async (host) => {
      for (const channel of host.channels.values()) harness.addChannel(channel);
      installCommands({ harness, approvals: { mode: "off", tools: [] }, skills: () => [], reloadSkills: async () => {},
        personality: { current: undefined, available: async () => [], set: async () => {} },
        admins: ["operator"], openAdmin: true, agent: "fixture", restart: async () => {} });
      await harness.start();
      await (globalThis as any).testPluginDeliver({ session: "c1", target: "t", text: "/pause", sender: "operator", id: "x" });
      await harness.drained();
      assert.equal(harness.paused, false);
    });
  } finally { await harness.stop(0); }
});
