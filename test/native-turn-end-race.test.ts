import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { PiSession } from "../src/runtime/pi.js";
import { NativeTurnEndedError } from "../src/runtime/pre-delivery-error.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

/** Real SDK AgentSession on the offline faux provider; records every request's user texts. */
async function realSession(t: { after(fn: () => unknown): void }) {
  const home = await mkdtemp(path.join(os.tmpdir(), "turn-end-race-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider();
  models.registerNativeProvider(faux.provider);
  const requests: string[][] = [];
  const answer = (context: any) => {
    requests.push(context.messages.filter((m: any) => m.role === "user").map((m: any) =>
      typeof m.content === "string" ? m.content : m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("")));
    return fauxAssistantMessage(`reply ${requests.length}`);
  };
  faux.setResponses(Array.from({ length: 8 }, () => answer));
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd: home, agentDir: home, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: home, agentDir: home, modelRuntime: models, model: faux.getModel(),
    settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(home), tools: [] });
  t.after(() => session.dispose());
  return { session, models, requests };
}

test("real SDK: sweeping session leftovers must preserve foreign agent queue entries", async t => {
  const { session, models } = await realSession(t);
  const pi = new PiSession(session, models as never, {});
  const foreign = { role: "user" as const, content: [{ type: "text" as const, text: "foreign input" }], timestamp: Date.now() };
  session.agent.steer(foreign);
  await session.followUp("owned input", undefined, { source: "rpc" });

  // Exercise the same settle-time sweep without starting a model request.
  (pi as any).sweepUndelivered();
  assert.ok(session.agent.peekQueuedMessages().includes(foreign), "foreign agent entry must remain queued");
});

for (const mode of ["followUp", "steer"] as const) {
  test(`real SDK: turn end removes ${mode} registered by PiSession but preserves foreign entries`, async t => {
    const { session, models } = await realSession(t);
    const foreign = { role: "user" as const, content: [{ type: "text" as const, text: "same" }], timestamp: Date.now() };
    const stop = new Error("stop before native run");
    const identity = { id: "owned" };
    const pi = new PiSession(session, models as never, {}, undefined, undefined, undefined, async () => {
      session.agent.steer(foreign);
      await session[mode]("same", undefined, { source: "rpc" });
      await pi[mode]("same", undefined, identity);
      throw stop;
    });

    await assert.rejects(pi.prompt("first task"), error => error === stop);
    assert.deepEqual(pi.takeUndeliveredInputs(), [identity]);
    assert.ok(session.agent.peekQueuedMessages().includes(foreign));
    assert.equal(session.pendingMessageCount, 1);
    assert.equal(mode === "steer" ? session.getSteeringMessages().length : session.getFollowUpMessages().length, 1);
  });

  test(`real SDK: ${mode} removes owned identical text without removing foreign entries`, async t => {
    const { session, models } = await realSession(t);
    const pi = new PiSession(session, models as never, {});
    const foreign = { role: "user" as const, content: [{ type: "text" as const, text: "same" }], timestamp: Date.now() };
    session.agent.steer(foreign);
    await session[mode]("same", undefined, { source: "rpc" });
    (pi as any).turn = { aborted: false, nativeStarted: false, nativeEnded: false };
    await pi[mode]("same");
    (pi as any).sweepUndelivered();
    assert.deepEqual(pi.takeUndeliveredInputs(), ["same"]);
    assert.ok(session.agent.peekQueuedMessages().includes(foreign));
    assert.equal(session.pendingMessageCount, 1);
    assert.equal(mode === "steer" ? session.getSteeringMessages().length : session.getFollowUpMessages().length, 1);
  });

  test(`real SDK: ${mode} after native run settled but while prompting is not attached to the next unrelated turn`, async t => {
    const { session, models, requests } = await realSession(t);
    let late: Promise<unknown> | undefined;
    let window: { prompting: boolean; streaming: boolean } | undefined;
    const pi: PiSession = new PiSession(session, models as never, {}, async () => {
      // Exact boundary: SDK streaming has ended, the harness turn is still open.
      if (late || !pi.prompting) return;
      window = { prompting: pi.prompting, streaming: session.isStreaming };
      late = pi[mode]("late operator question").then(value => ({ value }), error => ({ error }));
      await late;
    });
    assert.equal(await pi.prompt("first task"), "reply 1");
    assert.deepEqual(window, { prompting: true, streaming: false }, "test reached the end-of-turn boundary");
    const outcome = await late as { value?: unknown; error?: unknown };
    assert.equal(await pi.prompt("unrelated next task"), "reply 2");
    assert.deepEqual(requests.map(r => r.filter(text => text.includes("late operator question")).length), [0, 0],
      `late ${mode} must not silently attach to the unrelated next turn's request`);
    assert.equal(requests.length, 2);
    assert.ok(outcome.error instanceof NativeTurnEndedError, `late ${mode} is rejected as known-undelivered, got ${JSON.stringify(outcome)}`);
    assert.equal(session.pendingMessageCount, 0, "nothing left in the native queue");
  });
}

test("real SDK: steer/followUp during an active native run still reach that run", async t => {
  const { session, models, requests } = await realSession(t);
  const pi = new PiSession(session, models as never, {});
  let delivered: unknown;
  const unsubscribe = session.subscribe(event => {
    if (event.type === "message_start" && event.message.role === "assistant" && delivered === undefined) {
      delivered = "pending";
      void pi.followUp("in-run follow-up").then(value => { delivered = value; }, error => { delivered = error; });
    }
  });
  t.after(unsubscribe);
  await pi.prompt("first task");
  assert.equal(delivered, "queued");
  assert.equal(requests.length, 2, "follow-up continued the same native run");
  assert.ok(requests[1].includes("in-run follow-up"));
  assert.equal(session.pendingMessageCount, 0);
});

for (const mode of ["steer", "followUp"] as const) {
  test(`Harness: ${mode} reclaims the exact identical-text order after selective sweep`, async () => {
    const foreign = { text: "same" };
    const queue = [foreign];
    const sdk = {
      isStreaming: true, model: { input: ["text"] },
      removeQueuedInput(handle: object) { const i = queue.indexOf(handle as typeof foreign); if (i < 0) return false; queue.splice(i, 1); return true; },
      async steer(text: string, _images: unknown, options: { onQueued(handle: object): void }) { const handle = { text }; queue.push(handle); options.onQueued(handle); return "queued" as const; },
      async followUp(text: string, images: unknown, options: { onQueued(handle: object): void }) { return this.steer(text, images, options); },
    };
    const pi = new PiSession(sdk as never, {} as never, {});
    (pi as any).turn = { aborted: false, nativeStarted: true };
    const first = { ...msg("same"), id: "first" };
    const second = { ...msg("same"), id: "second" };
    await pi[mode](first.text, undefined, first);
    await pi[mode](second.text, undefined, second);
    queue.splice(1, 1); // The first owned input was consumed; the second remains queued.
    sdk.isStreaming = false;
    (pi as any).sweepUndelivered();
    const harness = new Harness({ runtime: new FakeRuntime(), busyMode: "steer", log: () => {} });
    const state = { steered: [first, second], queue: [], unsaved: false };
    (harness as any).reclaimUndeliveredInputs(state, pi);
    assert.deepEqual(state.queue.map((item: any) => item.id), ["second"]);
    assert.deepEqual(state.steered.map((item: any) => item.id), ["first"]);
    assert.deepEqual(queue, [foreign]);
  });
}

for (const mode of ["steer", "followUp"] as const) test(`Harness: swept explicit ${mode} stays held across recovery`, () => {
  const harness = new Harness({ runtime: new FakeRuntime(), log: () => {} });
  const input = { ...msg("explicit"), id: mode, deliveryMode: mode, nativeFollowUpAttempted: true };
  const state: any = { key: "mem:room1", steered: [input], queue: [], tasks: [], unsaved: false };
  (harness as any).reclaimUndeliveredInputs(state, { takeUndeliveredInputs: () => [input] });
  assert.deepEqual(state.queue, []);
  assert.equal(state.heldRecoveryInputs[0], input);
  assert.equal(input.nativeFollowUpAttempted, undefined);
  assert.equal(state.heldRecoveryInputs[0].deliveryMode, mode);
});

test("Harness: a native text prefix must not identify a different input", () => {
  const harness = new Harness({ runtime: new FakeRuntime(), busyMode: "steer", log: () => {} });
  const short = { ...msg("same"), id: "short" };
  const exact = { ...msg("same\n\nmore"), id: "exact" };
  const state = { steered: [short, exact], queue: [], unsaved: false };
  (harness as any).reclaimUndeliveredInputs(state, { takeUndeliveredInputs: () => [exact.text] });
  assert.deepEqual(state.queue.map((item: any) => item.id), ["exact"]);
  assert.deepEqual(state.steered.map((item: any) => item.id), ["short"]);
});

test("Harness: a late explicit native rejection is held, never converted into a new turn", async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, busyMode: "steer", log: () => {} });
  harness.addChannel(new MemoryChannel());
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  let calls = 0;
  session.followUp = async () => { calls++; throw new NativeTurnEndedError("Native run already ended; input was not delivered"); };
  const release = session.hold();
  await harness.submit(msg("running"));
  while (session.prompts.length < 1) await new Promise(resolve => setTimeout(resolve, 5));
  await harness.submit({ ...msg("late question"), id: "late-follow-up", deliveryMode: "followUp" });
  release();
  await harness.drained();
  assert.equal(calls, 1, "native delivery attempted once, never retried");
  assert.equal(session.prompts.length, 1);
  assert.equal(harness.state("mem:room1").heldRecoveryInputs?.[0]?.id, "late-follow-up");
});

test("Harness: explicit input swept unconsumed at settle is held", async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, busyMode: "steer", log: () => {} });
  harness.addChannel(new MemoryChannel());
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")! as any;
  let undelivered: string[] = [];
  session.followUp = async (text: string) => { undelivered.push(text); return "queued"; };
  session.takeUndeliveredInputs = () => undelivered.splice(0);
  const release = session.hold();
  await harness.submit(msg("running"));
  while (session.prompts.length < 1) await new Promise(resolve => setTimeout(resolve, 5));
  await harness.submit({ ...msg("swept question"), id: "swept-follow-up", deliveryMode: "followUp" });
  release();
  await harness.drained();
  assert.equal(session.prompts.length, 1);
  assert.equal(harness.state("mem:room1").heldRecoveryInputs?.[0]?.id, "swept-follow-up");
  undelivered = [];
});
