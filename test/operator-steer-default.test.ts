import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import type { Address, Channel, Inbound, SendMeta } from "../src/types.js";
import { FakeRuntime } from "./fakes.js";

/** Operator steering must reach a running turn at its next model boundary instead
 * of waiting minutes behind it, regardless of the configured busy mode. */
class OperatorChannel implements Channel {
  sent: Array<{ to: Address; text: string; meta?: SendMeta }> = [];
  deliver?: (input: Inbound) => Promise<void>;
  constructor(readonly name: string, readonly operatorSender?: string) {}
  async start(deliver: (input: Inbound) => Promise<void>) { this.deliver = deliver; }
  async send(to: Address, text: string, meta?: SendMeta) { this.sent.push({ to, text, meta }); }
  async stop() {}
}

const key = "webui:c1";
const replyTo = { channel: "webui", target: "c1" };
const from = (text: string, sender: string, extra: Partial<Inbound> = {}): Inbound =>
  ({ sessionKey: key, source: "channel", sender, text, replyTo, ...extra });

async function setup(t: import("node:test").TestContext, lifecycle = false, labeler = false) {
  const labelCalls: string[] = [];
  const runtime = new FakeRuntime();
  let store: ExecutionStore | undefined;
  if (lifecycle) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "operator-steer-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  }
  // Raiden's production shape: durable chat orders with explicit chat jobs.
  const harness = new Harness({ runtime, busyMode: "queue", tickMs: 60_000, log: () => {},
    ...(labeler ? { topicLabeler: async (text: string) => { labelCalls.push(text); return ["classified"]; } } : {}),
    ...(store ? { executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true } } : {}) });
  harness.onStateChange = async () => {};
  const channel = new OperatorChannel("webui", "webui:local");
  harness.addChannel(channel);
  await harness.start();
  await harness.sessionFor(key);
  const session = runtime.sessions.get(key)!;
  /** Hold the next prompt and resolve once the model call has actually started. */
  const holdStarted = () => {
    let started!: () => void;
    const promptStarted = new Promise<void>(resolve => { started = resolve; });
    return { release: session.hold(started), promptStarted };
  };
  return { harness, channel, session, holdStarted, labelCalls };
}

for (const [lifecycle, labeler] of [[false, false], [true, false], [true, true]] as const) for (const [label, running] of [
  ["continuation", { source: "loop" as const }],
  ["operator turn", { source: "channel" as const, sender: "webui:local" }],
] as const) {
  test(`queue busy mode${lifecycle ? " with chat orders" : ""}${labeler ? " and topic labeler" : ""}: operator message steers a running ${label} immediately`, async t => {
    const { harness, channel, session, holdStarted, labelCalls } = await setup(t, lifecycle, labeler);
    const { release, promptStarted } = holdStarted();
    try {
      await channel.deliver!(from("running", "webui:local", running));
      await promptStarted;
      await channel.deliver!(from("change direction", "webui:local"));
      assert.deepEqual(session.steered, ["change direction"], "steered before the running turn ends");
      assert.deepEqual(session.prompts, ["running"]);
      assert.ok(!labelCalls.includes("change direction"), "steering does not wait for semantic topic labeling");
    } finally {
      release();
      await harness.drained();
      await harness.stop(1000);
    }
    assert.deepEqual(session.prompts, ["running"], "steering is not replayed as a separate turn");
  });
}

test("queue busy mode: a non-operator sender still waits for its own turn", async t => {
  const { harness, channel, session } = await setup(t);
  const release = session.hold();
  try {
    await channel.deliver!(from("running", "webui:local"));
    await new Promise(resolve => setImmediate(resolve));
    await channel.deliver!(from("someone else", "@guest:x"));
    assert.deepEqual(session.steered, []);
  } finally {
    release();
    await harness.drained();
    await harness.stop(1000);
  }
  assert.deepEqual(session.prompts, ["running", "someone else"]);
});

test('operator reply during settlement runs exactly once after the old turn, not as incomplete steering', async t=>{
  const {harness,channel,session}=await setup(t,true,true);
  const entered=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  harness.opts.afterTurn=async(input,reply)=>{if(input.text==='first'){entered.resolve();await finish.promise;}return reply};
  const late=()=>from('Use GitOps via ArgoCD','webui:local',{id:'clarification',deliveryMode:'steer'});
  try {
    await channel.deliver!(from('first','webui:local',{id:'question'}));await entered.promise;
    await channel.deliver!(late());await channel.deliver!(late());
    const s=harness.state(key);assert.equal(s.queue.length,1);assert.equal(s.queue[0]?.deliveryMode,'idle');
    assert.equal(s.heldRecoveryInputs?.length??0,0);assert.deepEqual(session.steered,[]);
  } finally {finish.resolve();await harness.drained();await harness.stop(1000);}
  assert.deepEqual(session.prompts,['first','Use GitOps via ArgoCD']);
});

test("explicit idle delivery from the operator still queues", async t => {
  const { harness, channel, session } = await setup(t);
  const release = session.hold();
  try {
    await channel.deliver!(from("running", "webui:local"));
    await new Promise(resolve => setImmediate(resolve));
    await channel.deliver!(from("later", "webui:local", { deliveryMode: "idle" }));
    assert.deepEqual(session.steered, []);
  } finally {
    release();
    await harness.drained();
    await harness.stop(1000);
  }
  assert.deepEqual(session.prompts, ["running", "later"]);
});

test("an operator slash command during a running turn is not steered into it", async t => {
  const { harness, channel, session, holdStarted } = await setup(t);
  const { release, promptStarted } = holdStarted();
  try {
    await channel.deliver!(from("running", "webui:local"));
    await promptStarted;
    await channel.deliver!(from("/status", "webui:local"));
    assert.deepEqual(session.steered, []);
  } finally {
    release();
    await harness.drained();
    await harness.stop(1000);
  }
});
