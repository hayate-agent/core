import assert from "node:assert/strict";
import { ModelRefusalError } from "../src/model-refusal.js";
import { test } from "node:test";
import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { PiSession, toTurnEvent, boundedMaintenance } from "../src/runtime/pi.js";

import type { LanguagePolicy } from "../src/language.js";

const A = { provider: "p", id: "a" };
const B = { provider: "p", id: "b" };

/** Minimal stand-in for PI's AgentSession (only what PiSession touches). */
function fakeAgentSession() {
  const s = {
    model: A as unknown,
    sessionManager: SessionManager.inMemory(),
    refreshContext() {},
    thinkingLevel: "high",
    isCompacting: false,
    messages: [] as unknown[],
    prompts: [] as string[],
    promptOptions: [] as unknown[],
    failSetModel: (_m: unknown) => false,
    gate: undefined as Promise<void> | undefined,
    async setModel(m: unknown) {
      if (s.gate) await s.gate;
      if (s.failSetModel(m)) throw new Error("setModel failed");
      s.model = m;
      if (m === B) s.thinkingLevel = "off"; // model B has no reasoning: PI clamps
    },
    setThinkingLevel(l: string) {
      s.thinkingLevel = s.model === B ? "off" : l;
    },
    listener: undefined as ((event: any) => void) | undefined,
    subscribedAt: 0,
    subscribe(listener: (event: any) => void) { s.subscribedAt = s.messages.length; s.listener = listener; return () => { s.listener = undefined; }; },
    last: "",
    async prompt(text: string, options?: unknown) {
      s.prompts.push(text);
      s.promptOptions.push(options);
      s.last = `ran on ${(s.model as { id: string }).id}`;
      s.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: s.last }] });
    },
    emitMessages() {
      for (const message of s.messages.slice(s.subscribedAt)) s.listener?.({ type: "message_end", message });
      s.subscribedAt = s.messages.length;
    },
    async waitForIdle() { s.emitMessages(); },
    async abort() {},
    abortCompaction() {},
    getLastAssistantText: () => s.last,
  };
  return s;
}
const models = { getModel: (_p: string, id: string) => (id === "a" ? A : id === "b" ? B : undefined) };

test("PiSession retains the dispatch fence until idle after prompt rejection", async () => {
  const agent = fakeAgentSession();
  const slot: { active?: boolean; beforeToolDispatch?: unknown } = {};
  let release!: () => void;
  let idleEntered!: () => void;
  const entered = new Promise<void>(resolve => { idleEntered = resolve; });
  const idle = new Promise<void>(resolve => { release = resolve; });
  agent.prompt = async () => { throw new Error("prompt failed"); };
  agent.waitForIdle = async () => { idleEntered(); await idle; };
  const session = new PiSession(agent as never, models as never, slot, undefined, undefined, undefined, undefined, undefined);
  const turn = session.prompt("hello", { beforeToolDispatch: async () => {} });
  await entered;
  assert.equal(slot.active, true);
  assert.equal(typeof slot.beforeToolDispatch, "function");
  release();
  await assert.rejects(turn, /prompt failed/);
  assert.equal(slot.active, false);
  assert.equal(slot.beforeToolDispatch, undefined);
});

test("followUp delegates to the native follow-up queue, not steer or prompt", async () => {
  const calls: string[] = [];
  const agent = {
    isStreaming: true, // native delivery is only offered while a run can consume it
    removeQueuedInput: () => false,
    followUp: async (text: string, _images: unknown, options: { onQueued(handle: object): void }) => { calls.push(`followUp:${text}`); options.onQueued({}); return "queued"; },
    steer: async (text: string) => { calls.push(`steer:${text}`); },
    prompt: async (text: string) => { calls.push(`prompt:${text}`); },
  };
  const session = new PiSession(agent as never, models as never, {});
  assert.equal(await session.followUp("next"), "queued");
  assert.deepEqual(calls, ["followUp:next"]);
});

test("followUp preserves a native input handler's handled disposition", async () => {
  const agent = { isStreaming: true, removeQueuedInput: () => false, followUp: async () => "handled" };
  const session = new PiSession(agent as never, models as never, {});
  assert.equal(await session.followUp("next"), "handled");
});

test("followUp propagates an uncertain native failure without retrying", async () => {
  let calls = 0;
  const failure = new Error("native queue outcome unknown");
  const agent = { isStreaming: true, removeQueuedInput: () => false, followUp: async () => { calls++; throw failure; } };
  const session = new PiSession(agent as never, models as never, {});
  await assert.rejects(session.followUp("next"), error => error === failure);
  assert.equal(calls, 1);
});

test("MCP language policy is captured once per main/worker turn, cleared and refreshed at the next boundary", async () => {
  for (const role of ["main", "worker"]) {
    const agent = fakeAgentSession(), slot: { instructions?: string; mcpInstructions?: string } = {};
    let policy: LanguagePolicy = { mcp: { tickets: "de" } };
    const original = agent.prompt.bind(agent);
    const captured: string[] = [];
    agent.prompt = async (text, options) => {
      captured.push(slot.mcpInstructions!);
      policy = { mcp: { tickets: "ru" } };
      assert.equal(slot.mcpInstructions, captured.at(-1), `${role} must not observe mid-turn policy changes`);
      await original(text, options);
    };
    const session = new PiSession(agent as never, models as never, slot, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => policy);
    await session.prompt("first"); assert.match(captured[0], /"tickets":"de"/); assert.equal(slot.mcpInstructions, undefined);
    await session.prompt("second"); assert.match(captured[1], /"tickets":"ru"/);
    await session.prompt("host snapshot", { languagePolicy: { mcp: { tickets: "es" } } }); assert.match(captured[2], /"tickets":"es"/);
  }
});

function make() {
  const agent = fakeAgentSession();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const session = new PiSession(agent as any, models as any, {});
  return { agent, session };
}

test('PiSession passes actual image blocks into SDK prompt options', async () => {
  const { agent, session } = make();
  agent.model = { ...A, input: ['text', 'image'] };
  const images = [{ type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgo=' }];
  await session.prompt('describe', { images });
  assert.deepEqual(agent.promptOptions[0], { source: 'rpc', images });
});

test('PiSession rejects image input on text-only or unknown-capability models before SDK call', async () => {
  for (const model of [{ ...A, input: ['text'] }, A]) {
    const { agent, session } = make(); agent.model = model;
    await assert.rejects(session.prompt('describe', { images: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] }), /does not support/);
    assert.equal(agent.prompts.length, 0);
  }
});

test("archive preserves tool-call arguments and result correlation for interrupted execution", () => {
  const agent = fakeAgentSession();
  const branch = [
    { id: "call", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call42", name: "create_pr", arguments: { branch: "fix/a", title: "Already created" } }] } },
    { id: "receipt", type: "message", message: { role: "toolResult", toolCallId: "call42", toolName: "create_pr", isError: false, content: [{ type: "text", text: "Created PR 12" }] } },
  ];
  Object.assign(agent, { sessionManager: { getBranch: () => branch } });
  const session = new PiSession(agent as never, models as never, {});
  const entries = session.archiveEntries();
  assert.equal(entries.length, 2);
  assert.deepEqual(JSON.parse(entries[0].text), { type: "toolCall", id: "call42", name: "create_pr", arguments: { branch: "fix/a", title: "Already created" } });
  assert.deepEqual(JSON.parse(entries[1].text), { type: "toolResult", toolCallId: "call42", toolName: "create_pr", isError: false, text: "Created PR 12" });
  assert.equal(branch[0].message.content[0].id, "call42");
});

test("maintenance deadline aborts compaction and rejects instead of hanging", async () => {
  let aborted = 0;
  await assert.rejects(boundedMaintenance(() => new Promise(() => {}), () => { aborted++; }, 10), /deadline/);
  assert.equal(aborted, 1);
});

test("PiSession: observes clamped selection before restore, separate from usage", async () => {
  const { agent, session } = make(); const events: any[] = [];
  agent.emitMessages = () => {};
  await session.prompt("override", { model: "p/b", thinking: "high", onEvent: e => events.push(e) });
  assert.deepEqual(events.filter(e => e.type === "execution"), [{ type: "execution", selection: { model: "p/b", thinking: "off" } }]);
  assert.equal(agent.model, A); assert.equal(agent.thinkingLevel, "high");
  assert.equal(events.some(e => e.type === "usage"), false);
  events.length = 0;
  await session.prompt("defaults", { onEvent: e => events.push(e) });
  assert.deepEqual(events[0], { type: "execution", selection: { model: "p/a", thinking: "high" } });
  await session.prompt("observer fails", { onEvent: () => { throw Error("display failed"); } });
  assert.equal(agent.prompts.length, 3);
});

test("PiSession: denied execution publishes no selection", async () => {
  const { session } = make(); const events: any[] = [];
  await assert.rejects(session.prompt("denied", { beforeExecution: () => { throw Error("denied"); }, onEvent: e => events.push(e) }), /denied/);
  assert.deepEqual(events, []);
});

test("maintenance timeout has a stable safe code", async () => {
  await assert.rejects(boundedMaintenance(() => new Promise(() => {}), () => {}, 1), (err: any) => err.code === "timeout");
});

for (const kind of ["cancelled", "save"] as const) test(`maintenance ${kind} has a safe stage and code`, async () => {
  const agent = fakeAgentSession();
  Object.assign(agent, { compact: async () => { if (kind === "cancelled") throw Error("Compaction cancelled"); return { summary: "checkpoint" }; } });
  const session = new PiSession(agent as never, models as never, {}, async () => { throw Object.assign(Error("secret path"), { code: "ENOSPC" }); });
  await assert.rejects(session.summarize("state"), (err: any) => err.stage === (kind === "save" ? "save" : "summary") && err.code === (kind === "save" ? "ENOSPC" : "cancelled") && !err.message.includes("secret"));
});

test("explicit off supplies reasoning_effort none and restores model metadata", async () => {
  const agent = fakeAgentSession();
  const local = { provider: "local", id: "reasoner", api: "openai-completions", reasoning: true };
  agent.model = local;
  let sampled: unknown;
  agent.prompt = async () => { sampled = agent.model; agent.last = "{}"; };
  const session = new PiSession(agent as never, models as never, {}, undefined, undefined, undefined, undefined, undefined, () => ["local/reasoner"]);
  await session.prompt("JSON", { thinking: "off" });
  assert.equal((sampled as any).samplingParamsByThinkingLevel.off.reasoning_effort, "none");
  assert.equal(agent.model, local);
});

test("config-owned model opt-in works without environment and stays model scoped", async () => {
  const agent = fakeAgentSession();
  (agent as any).model = { ...A, api: "openai-completions" };
  const session = new PiSession(agent as never, models as never, {}, undefined, undefined, undefined, undefined, undefined, () => ["p/a"]);
  let payload: any;
  agent.prompt = async () => {
    payload = { temperature: 0, reasoning_effort: "medium",
      ...(agent.model as any).samplingParamsByThinkingLevel?.[agent.thinkingLevel] };
    agent.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "{}" }] });
  };
  await session.prompt("JSON", { thinking: "off" });
  assert.equal(payload.reasoning_effort, "none");
  assert.equal(payload.temperature, 0);
  await session.prompt("JSON", { thinking: "medium" });
  assert.equal(payload.reasoning_effort, "medium", "opt-in must not override explicit thinking");
  (agent as any).model = { ...A, id: "other", api: "openai-completions" };
  await session.prompt("JSON", { thinking: "off" });
  assert.equal(payload.reasoning_effort, "medium", "opt-in must match the exact model");
});

test("off does not inject unsupported none into models without explicit opt-in", async () => {
  const agent = fakeAgentSession();
  const model = { provider: "openai", id: "o3-mini", api: "openai-completions", reasoning: true };
  agent.model = model;
  let sampled: unknown;
  agent.prompt = async () => { sampled = agent.model; agent.last = "{}"; };
  const session = new PiSession(agent as never, models as never, {}, undefined, undefined, undefined, undefined, undefined, () => ["local/reasoner"]);
  await session.prompt("JSON", { thinking: "off" });
  assert.equal(sampled, model);
  assert.equal((sampled as any).samplingParamsByThinkingLevel, undefined);
});

test("PiSession abort also interrupts compaction outside a streaming prompt", async () => {
  const agent = fakeAgentSession(); let aborted = 0;
  agent.abortCompaction = () => { aborted++; };
  const session = new PiSession(agent as never, models as never, {});
  await session.abort(); assert.equal(aborted, 1);
});

test("PiSession: refreshes context before every prompt without replacing the session", async () => {
  const agent = fakeAgentSession();
  let refreshes = 0;
  const session = new PiSession(agent as never, models as never, {}, undefined, undefined, undefined, async () => { refreshes++; });
  await session.prompt("first");
  await session.prompt("second");
  assert.equal(refreshes, 2);
  assert.deepEqual(agent.prompts, ["first", "second"]);
});

test("PiSession: authorization is rechecked after runtime preparation", async () => {
  const agent = fakeAgentSession();
  let expired = false;
  const session = new PiSession(agent as never, models as never, {}, undefined, undefined, undefined, async () => { expired = true; });
  await assert.rejects(session.prompt("expired", { beforeExecution: () => {
    assert.equal(expired, true);
    throw Error("authorization expired");
  } }), /authorization expired/);
  assert.deepEqual(agent.prompts, []);
});

test("PiSession: explicit session selections record provenance, per-turn overrides do not", async () => {
  const agent = fakeAgentSession();
  let selections = 0;
  const session = new PiSession(agent as any, models as any, {}, undefined, undefined, undefined, undefined, () => { selections++; });
  await session.setModel("p/a");
  await session.setThinking("medium");
  assert.equal(selections, 2);
  await session.prompt("override", { model: "p/b", thinking: "low" });
  assert.equal(selections, 2, "temporary API overrides must not record local intent");
});

test("PiSession: abort during override setup prevents the prompt from starting", async () => {
  const { agent, session } = make();
  let release!: () => void;
  agent.gate = new Promise((r) => (release = r));
  const running = session.prompt("work", { model: "p/b" });
  await new Promise((r) => setImmediate(r));
  await session.abort();
  agent.gate = undefined;
  release();
  assert.equal(await running, "");
  assert.deepEqual(agent.prompts, []);
  assert.equal(agent.model, A, "override undone");
});

test("PiSession: failed model restoration is retried before the next turn, never silently kept", async () => {
  const { agent, session } = make();
  agent.failSetModel = (m) => m === A;
  assert.equal(await session.prompt("one", { model: "p/b", thinking: "low" }), "ran on b");
  assert.equal(agent.model, B);
  // Restoration still failing: the next turn fails instead of running on the override.
  await assert.rejects(session.prompt("two"), /setModel failed/);
  assert.deepEqual(agent.prompts, ["one"]);
  // Stop while the restoration retry is in flight: the turn must not start afterwards.
  agent.failSetModel = () => false;
  let release!: () => void;
  agent.gate = new Promise((r) => (release = r));
  const stopped = session.prompt("stopped");
  await new Promise((r) => setImmediate(r));
  await session.abort();
  agent.gate = undefined;
  release();
  assert.equal(await stopped, "");
  assert.equal(agent.model, A);
  assert.equal(agent.thinkingLevel, "high", "thinking restored with the model");
  assert.equal(await session.prompt("three"), "ran on a");
  assert.deepEqual(agent.prompts, ["one", "three"]);
});

test("PiSession: restoration exception releases prompt reservation after checkpoint", async () => {
  const agent = fakeAgentSession();
  const setThinkingLevel = agent.setThinkingLevel;
  const failure = new Error("restoring thinking failed");
  let throwOnRestore = true;
  agent.setThinkingLevel = level => {
    if (level === "high" && throwOnRestore) {
      throwOnRestore = false;
      throw failure;
    }
    setThinkingLevel(level);
  };
  let checkpoints = 0;
  let releaseCheckpoint!: () => void;
  let checkpointStarted!: () => void;
  const started = new Promise<void>(resolve => { checkpointStarted = resolve; });
  const gate = new Promise<void>(resolve => { releaseCheckpoint = resolve; });
  const session = new PiSession(agent as never, models as never, {}, async () => {
    checkpoints++;
    if (checkpoints === 1) { checkpointStarted(); await gate; }
  });

  const first = session.prompt("first", { thinking: "medium" });
  const rejection = assert.rejects(first, error => error === failure);
  await started;
  assert.equal(session.prompting, true, "reservation remains held through checkpoint");
  releaseCheckpoint();
  await rejection;
  assert.equal(session.prompting, false, "restoration failure must release the prompt reservation");
  assert.equal(checkpoints, 1, "checkpoint barrier must run despite restoration failure");
  assert.equal(await session.prompt("next"), "ran on a");
  assert.equal(agent.thinkingLevel, "high", "failed restoration is retried before the next prompt");
});

test("PiSession: thinking clamped by a per-turn model is restored after the model", async () => {
  const { agent, session } = make();
  assert.equal(await session.prompt("x", { model: "p/b" }), "ran on b");
  assert.equal(agent.model, A);
  assert.equal(agent.thinkingLevel, "high");
  await session.prompt("y", { model: "p/b", thinking: "medium" });
  assert.equal(agent.thinkingLevel, "high");
});

for (const ending of ["empty-abort", "partial-abort", "no-message", "empty", "tool-only", "fresh"] as const) {
  test(`PiSession: ${ending} attributes output only to this prompt`, async () => {
    const { agent, session } = make();
    agent.messages.push({ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "old handover" }] });
    agent.getLastAssistantText = () => AgentSession.prototype.getLastAssistantText.call(agent as never) ?? "";
    agent.prompt = async () => {
      if (ending === "no-message") return;
      agent.messages.push({ role: "assistant", stopReason: ending.endsWith("abort") ? "aborted" : "stop",
        content: ending === "fresh" || ending === "partial-abort" ? [{ type: "text", text: "fresh answer" }] : ending === "tool-only" ? [{ type: "toolCall", id: "t", name: "read", arguments: {} }] : [] });
      if (ending === "fresh") agent.last = "fresh answer";
      else if (ending !== "empty-abort") agent.last = "";
    };
    if (ending.endsWith("abort")) {
      await assert.rejects(session.prompt("next"), /interrupted without host cancellation/);
    } else {
      assert.equal(await session.prompt("next"), ending === "fresh" ? "fresh answer" : "");
    }
  });
}

for (const boundary of ["generation", "idle", "checkpoint"] as const) {
  test(`PiSession: abort during ${boundary} suppresses final prose and next prompt recovers`, async () => {
    const agent = fakeAgentSession();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(r => { enter = r; });
    const gate = new Promise<void>(r => { release = r; });
    const block = async () => { enter(); await gate; };
    const original = agent.prompt;
    agent.prompt = async text => { await original(text); if (boundary === "generation") await block(); };
    if (boundary === "idle") agent.waitForIdle = block;
    const session = new PiSession(agent as never, models as never, {}, boundary === "checkpoint" ? block : undefined);
    const running = session.prompt("stopped");
    await entered;
    await session.abort(); release();
    assert.equal(await running, "");
    agent.waitForIdle = async () => { agent.emitMessages(); };
    assert.equal(await session.prompt("next"), "ran on a");
  });
}

test("PiSession: old provider failure is not attributed to an empty new prompt", async () => {
  const { agent, session } = make();
  agent.messages.push({ role: "assistant", stopReason: "error", errorMessage: "old failure", content: [] });
  agent.prompt = async () => {};
  assert.equal(await session.prompt("next"), "");
});

test("PiSession: SDK abort without host cancellation cannot settle as an empty success", async () => {
  const { agent, session } = make();
  agent.prompt = async () => {
    agent.messages.push({ role: "assistant", stopReason: "aborted", errorMessage: "Request aborted", content: [] });
  };
  // No session.abort() was requested. Do not run afterTurn/nightly completion
  // with an empty success after a provider/SDK interruption.
  await assert.rejects(session.prompt("next"), /abort|interrupt/i);
});

test("PiSession: provider error stop surfaces as a failure", async () => {
  const { agent, session } = make();
  agent.prompt = async (text: string) => {
    agent.prompts.push(text);
    agent.messages.push({ role: "assistant", stopReason: "error", errorMessage: "429 upstream", content: [] });
  };
  await assert.rejects(session.prompt("x"), (error: unknown) => /429 upstream/.test(String(error)) && !(error instanceof ModelRefusalError));
});

test("PiSession: provider content-filter refusal surfaces as a typed refusal", async () => {
  const { agent, session } = make();
  agent.prompt = async () => {
    agent.messages.push({ role: "assistant", stopReason: "error", rawStopReason: "refusal", errorMessage: "claude refusal (cyber)", content: [] });
  };
  await assert.rejects(session.prompt("x"), (error: unknown) => error instanceof ModelRefusalError && error.explanation === "claude refusal (cyber)");
});

test('display excludes only the bound host receipt and preserves actual sensitive output', async () => {
  const {skillReceipt}=await import('../src/adaptive-skills.js');
  const receipt=skillReceipt('abc','bash');
  for(const parts of [['ok',receipt],['ok'+receipt],['secret=example',receipt],['ok',skillReceipt('other','bash')],['',receipt]]){
    const result={content:parts.map(text=>({type:'text',text}))};
    const event=toTurnEvent({type:'tool_execution_end',toolCallId:'abc',toolName:'bash',result,isError:false} as any)!;
    assert.ok(event.type==='tool');
    if(parts.at(-1)!.endsWith(receipt)){
      assert.equal(event.evidence,parts[0]!.replace(receipt,''));
      assert.doesNotMatch(event.detail!,/Host skill evidence receipt/);
    } else assert.match(event.evidence!,/Host skill evidence receipt/);
    assert.deepEqual(result.content.map(x=>x.text),parts);
  }
});
test("tool details are lazy, bounded and do not invoke payload getters", () => {
  let inspected = false;
  const payload = { body: "x".repeat(1_000_000), get secret() { inspected = true; throw new Error("getter"); } };
  const event = toTurnEvent({type:"tool_execution_end",toolName:"bash",result:payload,isError:false} as any)!;
  assert.equal(inspected,false);
  if (event.type !== "tool") throw new Error("wrong event");
  assert.ok(event.detail!.length <= 2000);
  assert.equal(inspected,false);
});

test("tool argument details preserve bounded array shape without invoking getters", () => {
  let inspected = false;
  const plan = [{ id: "diagnose" }, { id: "resolve" }];
  Object.defineProperty(plan, "2", { enumerable: true, get() { inspected = true; throw Error("getter"); } });
  const event = toTurnEvent({ type: "tool_execution_start", toolName: "plugin_tasks", args: { action: "propose-plan", plan } } as any)!;
  if (event.type !== "tool") throw Error("wrong event");
  assert.deepEqual(JSON.parse(event.detail!), { action: "propose-plan", plan: [{ id: "diagnose" }, { id: "resolve" }, null] });
  assert.equal(inspected, false);
});

test("toTurnEvent maps text deltas, tools and per-message usage", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ev = (e: unknown) => toTurnEvent(e as any);
  assert.deepEqual(ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } }), { type: "text", delta: "hi" });
  assert.deepEqual(ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "x" } }), { type: "model_progress", phase: "reasoning" });
  assert.deepEqual(ev({ type: "tool_execution_end", toolName: "bash", isError: true }), { type: "tool", phase: "end", name: "bash", error: true });
  assert.deepEqual(
    ev({
      type: "message_end",
      message: { role: "assistant", provider: "p", model: "a", thinkingLevel: "low", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.5 } } },
    }),
    { type: "usage", model: "p/a", thinking: "low", input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 0.5 },
  );
});
