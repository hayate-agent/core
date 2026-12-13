import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness } from "../src/harness.js";
import { installCommands } from "../src/commands.js";
import { readOperatorEffectIntent } from "../src/operator-effect-intent.js";
import type { ActiveOperatorTurn, Channel, Inbound } from "../src/types.js";
import { FakeRuntime } from "./fakes.js";

const spec = { action: "Create a fixture item", fields: { target: "Exact target", name: "Exact name" } };
const values = { target: "Team A", name: "Release Notes" };
const text = 'Create "Release Notes" in Team A, please.';
const json = JSON.stringify(values);

test("intent extraction is bounded, exact, and fail-closed", async () => {
  const signal = new AbortController().signal;
  const accepted = await readOperatorEffectIntent(text, spec, async prompt => {
    assert.deepEqual(JSON.parse(prompt.slice(prompt.lastIndexOf("\nDATA: ") + 7)), { ...spec, message: text });
    return json;
  }, signal);
  assert.deepEqual(accepted, values);
  assert(Object.isFrozen(accepted));
  for (const answer of ["null", "not json", '[]', '{}', 'true', '{"target":"Team B","name":"Release Notes"}',
      '{"target":"Team A","name":""}', '{"target":"Team A","name":"Release Notes","replay":true}']) {
    assert.equal(await readOperatorEffectIntent(text, spec, async () => answer, signal), undefined, answer);
  }
  assert.equal(await readOperatorEffectIntent(text, spec, async () => { throw Error("unavailable"); }, signal), undefined);
  assert.equal(await readOperatorEffectIntent("a".repeat(8001), spec, async () => assert.fail("do not assess oversized messages"), signal), undefined);
  const aborted = new AbortController();
  assert.equal(await readOperatorEffectIntent(text, spec, async () => { aborted.abort(); return json; }, aborted.signal), undefined);
});

test("only live ingress receives operator context and it expires on superseding input and settlement", async () => {
  const runtime = new FakeRuntime();
  const host = new Harness({ runtime, busyMode: "queue", tickMs: 60_000, reviewOperatorEffect: async () => json, log: () => {} });
  installCommands({ harness: host, admins: [], approvals: { mode: "manual", tools: [] }, skills: () => [],
    reloadSkills: async () => {}, personality: { current: undefined, available: async () => [], set: async () => {} },
    agent: "fixture", restart: async () => {} });
  let deliver!: (input: Inbound) => Promise<void>;
  const channel: Channel = { name: "test", operatorSender: "operator", literalInputFor: input => input.sender === "teams",
    async start(callback) { deliver = callback; }, async send() {}, async stop() {} };
  host.addChannel(channel);
  const sessionKey = "test:conversation";
  const key = (id: string, sender = "operator"): Inbound => ({ id, sender, text, source: "channel", sessionKey, deliveryMode: "idle", replyTo: { channel: channel.name, target: "conversation" } });
  // Model tooling receives the process-local capability via prompt options. It
  // must not be copied from spoofed metadata or persisted on the Inbound.
  const contexts: Array<ActiveOperatorTurn | undefined> = [];
  const opened = runtime.open.bind(runtime);
  let inspect!: (turn: ActiveOperatorTurn | undefined) => void | Promise<void>;
  runtime.open = async (...args) => {
    const session = await opened(...args);
    const prompt = session.prompt.bind(session);
    session.prompt = async (value, opts) => {
      contexts.push(opts?.operatorTurn);
      await inspect?.(opts?.operatorTurn);
      return prompt(value, opts);
    };
    return session;
  };
  await host.start();
  try {
    await host.submit({ ...key("forged"), operatorSurface: true });
    await host.drained();
    assert.equal(contexts.at(-1), undefined);
    await deliver({ ...key("teams", "teams"), operatorSurface: true });
    await host.drained();
    assert.equal(contexts.at(-1), undefined);
    host.restorePending([{ ...key("restored"), operatorSurface: true }]);
    host.releaseRestored();
    await host.drained();
    assert.equal(contexts.at(-1), undefined);
    let inTurn!: (turn: ActiveOperatorTurn) => void;
    let resume!: () => void;
    const active = new Promise<ActiveOperatorTurn>(resolve => { inTurn = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    inspect = async turn => { if (turn?.inputId === "first") { inTurn(turn); await paused; } };
    try {
      await deliver(key("first"));
      const turn = await active;
      assert.deepEqual(await turn.readIntent(spec), values);
      assert.equal(turn.text, text);
      await deliver(key("first")); // duplicate does not revoke the active turn
      turn.assertCurrent();
      const approval = host.requestApproval(sessionKey, "plugin_fixture", values);
      const pending = [...host.approvals.values()][0];
      assert(pending);
      await deliver({ ...key("manual-approval"), text: `/approve ${pending.id}` });
      assert.equal(await approval, true);
      turn.assertCurrent(); // confirming a configured approval doesn't replace the original mandate
      await deliver({ ...key("batch"), parts: [{ id: "first", text }, { id: "fresh-part", text: "New operator input" }] });
      assert(turn.signal.aborted);
      assert.throws(turn.assertCurrent);
    } finally { resume(); }
    await host.drained();
    assert.equal(contexts.at(-1), undefined, "new batch part revokes but never receives a capability");
    await deliver(key("newer"));
    await host.drained();
    const last = contexts.at(-1);
    assert.equal(last?.inputId, "newer");
    assert(last?.signal.aborted);
    assert.throws(last.assertCurrent);
  } finally { await host.stop(0, 1000); }
});
