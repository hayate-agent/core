import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ValidatorRegistry } from "../src/validator.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel } from "./fakes.js";
import { repetitions } from "../src/repetition-budget.js";
import { createDoneContract } from "../src/done-contract.js";
import { PluginHost } from "../src/plugins.js";
import { assessCompletion } from "../src/completion-check.js";
import { typeSafeDecisionPlugin, createTypeSafeAPIPlugin, typeSafeMinConfidence, DEFAULT_TYPESAFE_MIN_CONFIDENCE, TYPESAFE_VALIDATOR } from "../src/typesafe-decisions.js";

/** Real loopback SystemOne transport answering one fixed choice/confidence. */
async function fixture(t: import("node:test").TestContext, choice: string, confidence: number, minConfidence?: number) {
  const home = await mkdtemp(path.join(os.tmpdir(), "typesafe-floor-"));
  const file = path.join(home, "token"); await writeFile(file, "synthetic-token", { mode: 0o600 });
  let requests = 0;
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    requests++;
    const parsed = JSON.parse(body); const id = Object.keys(parsed.questions)[0]!;
    const keys = Object.keys(parsed.questions[id].criteria);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model: "openjev-latest", answers: { [id]: { type: "choice", choice, confidence,
      probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? 1 : 0])) } } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const endpoint = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1/systemone`;
  const host = new PluginHost(); host.validators.select(TYPESAFE_VALIDATOR);
  await host.load([], { agent: "test", home, cwd: home }, [], [], [typeSafeDecisionPlugin,
    createTypeSafeAPIPlugin({ endpoint, model: "openjev-latest", bearerTokenFile: file, timeoutMs: 2000, ...(minConfidence !== undefined ? { minConfidence } : {}) })]);
  t.after(async () => { await host.stop(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await rm(home, { recursive: true, force: true }); });
  return { registry: host.validators, requests: () => requests };
}
const input = { id: "assessment", source: "host" as const, sessionKey: "mem:floor", text: "synthetic" };
const strategy = () => "bounded synthetic evidence; no new authority";
const run = (registry: Parameters<typeof assessCompletion>[9], crossCheck?: Parameters<typeof assessCompletion>[10], diagnostics: unknown[] = []) =>
  assessCompletion({ review: async () => { throw Error("primary backend must not run for a classifier"); } }, input, "report", { task: "synthetic scope" },
    new AbortController().signal, undefined, Date.now, strategy, (...d) => diagnostics.push(d), 2000, registry, crossCheck);

test("TypeSafe floor defaults to a sensible 0.8 and rejects nonsense values", () => {
  assert.equal(DEFAULT_TYPESAFE_MIN_CONFIDENCE, 0.8);
  assert.equal(typeSafeMinConfidence(undefined), 0.8);
  assert.equal(typeSafeMinConfidence(0.75), 0.75);
  for (const bad of [0.2, 0.95, 1, 1.5, Number.NaN, "0.8"]) assert.throws(() => typeSafeMinConfidence(bad));
});

test("Minerva 0.89 'done' is accepted at the default floor without any model call", async t => {
  const env = await fixture(t, "done", 0.8947);
  let judged = 0;
  const verdict = await run(env.registry, async () => { judged++; return undefined; });
  assert.equal(verdict?.state, "completed"); assert.equal(env.requests(), 1); assert.equal(judged, 0);
});

test("below the floor the configured model validator cross-checks once instead of asking Main", async t => {
  const env = await fixture(t, "done", 0.56);
  const prompts: string[] = []; const diagnostics: unknown[] = [];
  const verdict = await run(env.registry, async () => ({ model: "p/validator", backend: { review: async (prompt, model) => {
    prompts.push(`${model}:${prompt}`); return '{"state":"continue","next":"Post the missing summary comment on the issue."}'; } } }), diagnostics);
  assert.deepEqual(verdict && { state: verdict.state, next: verdict.next }, { state: "continue", next: "Post the missing summary comment on the issue." });
  assert.equal(prompts.length, 1); assert.match(prompts[0]!, /^p\/validator:Definition-of-Done/); assert.match(prompts[0]!, /bounded synthetic evidence/);
  assert.deepEqual(diagnostics, [], "a decided cross-check is not reported as inconclusive");
});

test("floor is relax-only: values above the pinned 0.9 are rejected at configuration time", () => {
  assert.equal(typeSafeMinConfidence(0.9), 0.9);
  for (const raised of [0.91, 0.95, 0.99]) assert.throws(() => typeSafeMinConfidence(raised), /between 0.5 and 0.9/);
  assert.throws(() => createTypeSafeAPIPlugin({ endpoint: "http://127.0.0.1:1/v1/systemone", model: "m", bearerTokenFile: "/x", minConfidence: 0.95 }), /between 0.5 and 0.9/);
});

test("an operator floor of 0.9 routes 0.89 to the cross-check", async t => {
  const env = await fixture(t, "done", 0.89, 0.9);
  let judged = 0;
  const verdict = await run(env.registry, async () => ({ model: "p/validator", backend: { review: async () => { judged++; return '{"state":"completed"}'; } } }));
  assert.equal(verdict?.state, "completed"); assert.equal(judged, 1); assert.equal(env.requests(), 1);
});

test("without a configured model judge, low confidence stays honestly inconclusive", async t => {
  const env = await fixture(t, "done", 0.56); const diagnostics: unknown[] = [];
  assert.equal(await run(env.registry, async () => undefined, diagnostics), undefined);
  assert.equal((diagnostics[0] as unknown[])[0], "inconclusive");
  assert.match(JSON.stringify(diagnostics), /low_confidence; selected done, confidence 0.56/);
});

test("an uncertain cross-check stays inconclusive; nothing is invented", async t => {
  const env = await fixture(t, "more", 0.6); const diagnostics: unknown[] = [];
  const verdict = await run(env.registry, async () => ({ model: "p/validator", backend: { review: async () => '{"state":"uncertain"}' } }), diagnostics);
  assert.equal(verdict, undefined); assert.equal((diagnostics[0] as unknown[])[0], "inconclusive");
});

test("an explicit 'unknown' classifier choice is never re-admitted by the floor", async t => {
  const env = await fixture(t, "unknown", 0.99); let judged = 0;
  const verdict = await run(env.registry, async () => ({ model: "p/validator", backend: { review: async () => { judged++; return '{"state":"blocked"}'; } } }));
  assert.equal(verdict?.state, "blocked", "model judge decides"); assert.equal(judged, 1);
});

test("cross-check reuses the classifier's exact frozen prompt, not a second rendering", async () => {
  const registry = new ValidatorRegistry();
  let classifierPrompt = ""; let modelPrompt = ""; let renders = 0;
  registry.register({ apiVersion: 1, name: "classifier", version: 1, requiresModel: false, maxPromptBytes: 24000,
    async assess(request) { classifierPrompt = request.promptText; return { state: "uncertain" }; } });
  registry.select("classifier");
  const verdict = await assessCompletion({ review: async () => { throw Error("classifier does not use a model"); } },
    input, "report", { task: "scope" }, new AbortController().signal, undefined, Date.now,
    () => `scope and evidence snapshot ${++renders}`, undefined, 2000, registry,
    async () => ({ model: "p/validator", backend: { review: async prompt => { modelPrompt = prompt; return '{"state":"completed"}'; } } }));
  assert.equal(verdict?.state, "completed");
  assert.equal(renders, 1); assert.equal(modelPrompt, classifierPrompt);
});

for (const state of ['continue', 'blocked', 'waiting', 'completed'] as const) test(`classifier stagnation check respects independent terminal/wait verdict: ${state}`, async () => {
  const registry = new ValidatorRegistry();
  registry.register({ apiVersion: 1, name: 'classifier', version: 1, requiresModel: false,
    async assess() { return { state: 'continue', next: 'Original permitted step' }; } });
  registry.select('classifier');
  let calls = 0;
  const result = await assessCompletion({ review: async () => { throw Error('unused'); } }, input, 'report',
    { task: 'scope' }, new AbortController().signal, undefined, Date.now, strategy, undefined, 2000, registry,
    async () => ({ model: 'p/judge', backend: { review: async () => { calls++; return JSON.stringify({ state,
      next: 'Different judge suggestion', progress: { advanced: true, fingerprint: 'verified outcome' } }); } } }), true);
  assert.equal(calls, 1);
  assert.equal(result?.state, state);
  assert.equal(result?.next, state === 'continue' ? 'Original permitted step' : undefined,
    'independent stop is respected; a continuing progress check cannot invent a new operation');
  assert.equal(result?.progress?.advanced, state === 'continue' ? undefined : true,
    'novel milestone from a different action cannot authorize the classifier action');
});

for (const state of ['continue', 'blocked', 'waiting', 'completed'] as const) test(`waiting classifier reconciles progress without upgrading its authority: ${state}`, async t => {
  const env = await fixture(t, 'waiting', 0.99);
  let calls = 0;
  const result = await assessCompletion({ review: async () => { throw Error('unused'); } }, input, 'report',
    { task: 'scope' }, new AbortController().signal, undefined, Date.now, strategy, undefined, 2000, env.registry,
    async () => ({ model: 'p/judge', backend: { review: async () => { calls++; return JSON.stringify({ state,
      next: 'Different judge suggestion', progress: { advanced: true, fingerprint: 'verified remote delivery' } }); } } }), true);
  assert.equal(calls, 1);
  assert.equal(result?.state, state === 'continue' ? 'waiting' : state);
  assert.equal(result?.next, undefined, 'progress reconciliation cannot turn a wait into a new productive admission');
  assert.equal(result?.progress?.advanced, true);
});

for (const mode of ['novel', 'replay', 'unchanged'] as const) test(`charged remote wait with real classifier transport accounts ${mode} milestones`, async t => {
  const env = await fixture(t, 'waiting', 0.99);
  const key = 'mem:room1'; let now = 61000, turns = 0, judged = 0;
  const runtime = new FakeRuntime();
  const open = runtime.open.bind(runtime);
  runtime.open = async (...args) => {
    const session = await open(...args);
    session.prompt = async () => {
      turns++;
      await h.guardWaitTool(key, 'bash', { command: 'inspect remote deployment' });
      h.planContinuation(key, { state: 'waiting', next: 'Check the next existing deployment dependency', wait: {
        reason: 'Existing rollout progressing', retryAfterMs: 60000, deadline: 9000000 } });
      return mode === 'unchanged' ? 'Same pending deployment' : 'Verified remote milestone; next existing dependency pending';
    };
    return session;
  };
  const h = new Harness({ runtime, now: () => now, progressEvidence: async () => 'unchanged-tree',
    completionCheck: (current, reply, signal) => assessCompletion({ review: async () => { throw Error('unused'); } },
      current, reply, { task: 'Verify existing deployments' }, signal, undefined, () => now, strategy, undefined, 2000, env.registry,
      async () => ({ model: 'p/judge', backend: { review: async () => { judged++; return JSON.stringify({ state: 'waiting',
        progress: { advanced: mode !== 'unchanged', fingerprint: mode === 'novel' ? `verified-deployment-${turns}` : 'same-deployment' } }); } } }), true) });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key, task: { id: 'original', original: 'Verify existing deployments', state: 'waiting', depth: 27,
    next: 'Inspect existing rollout', wait: { reason: 'Existing rollout', nextAt: now, deadline: 9000000 },
    repetition: { version: 1, progressPolicy: 2, repetitions: 19, attempts: 19, evidence: [] } } }]);
  const iterations = mode === 'unchanged' ? 1 : mode === 'replay' ? 2 : 30;
  for (let i = 0; i < iterations; i++) {
    await h.tick(); await h.drained(); now += 60000;
    const task = h.state(key).task!;
    assert.equal(repetitions(task), mode === 'unchanged' ? 20 : mode === 'replay' ? i : 0);
    assert.equal(task.wait?.deadline, 9000000, 'progress never renews the fixed wait deadline');
  }
  assert.equal(turns, iterations); assert.equal(judged, iterations);
  const task = h.state(key).task!;
  assert.equal(task.repetition!.attempts, 19 + iterations, 'each charged wait is settled only once');
  if (mode === 'novel') assert.equal(task.state, 'waiting', 'more than twenty distinct milestones remain productive');
});

for (const outcome of ['unavailable', 'uncertain', 'throws'] as const) test(`waiting classifier gets no invented progress when judge is ${outcome}`, async t => {
  const env = await fixture(t, 'waiting', 0.99);
  const result = await assessCompletion({ review: async () => { throw Error('unused'); } }, input, 'report',
    { task: 'scope' }, new AbortController().signal, undefined, Date.now, strategy, undefined, 2000, env.registry,
    async () => outcome === 'unavailable' ? undefined : ({ model: 'p/judge', backend: { review: async () => {
      if (outcome === 'throws') throw Error('transport failed');
      return '{"state":"uncertain"}';
    } } }), true);
  assert.equal(result?.state, 'waiting'); assert.equal(result?.progress, undefined);
});

test('contract-gap cross-check receives explicit accounting in the SAME frozen prompt near stagnation', async t => {
  const env = await fixture(t, 'more', 0.99);
  const current = { ...input, doneContract: createDoneContract('Verify and publish existing change', input.sessionKey) };
  let calls = 0, renders = 0;
  const verdict = await assessCompletion({ review: async () => { throw Error('unused'); } }, current,
    'Candidate and unchanged base differ only in a test setup race, now corrected and verified', { task: current.doneContract.request },
    new AbortController().signal, undefined, Date.now, () => { renders++; return 'FROZEN-AUTHORITY-AND-RESULT'; }, undefined, 2000, env.registry,
    async () => ({ model: 'p/judge', backend: { review: async prompt => {
      calls++;
      assert.match(prompt, /HOST PROGRESS ACCOUNTING/);
      assert.match(prompt, /1-200 ASCII/);
      assert.match(prompt, /base\/candidate comparison/);
      assert.match(prompt, /FROZEN-AUTHORITY-AND-RESULT/);
      return JSON.stringify({ state: 'continue', next: 'Run remaining authorized publication checks',
        acceptance: { contractVersion: current.doneContract.version, criterionId: 'K0', observed: 'Test setup race corrected and verified', missing: 'Publication checks' },
        progress: { advanced: true, fingerprint: 'test-setup-admission-race-corrected' } });
    } } }), true);
  assert.equal(calls, 1, 'contract-gap judge does not need a second progress-only inference');
  assert.equal(renders, 1, 'cross-check must reuse the exact frozen snapshot');
  assert.equal(verdict?.progress?.advanced, true);
  assert.equal(verdict?.acceptance?.contractVersion, current.doneContract.version);
});

test('productive contract-carrying diagnostic work survives 30 charged turns without default-cwd edits', async t => {
  const env = await fixture(t, 'more', 0.99);
  const key = 'mem:room1'; let turns = 0;
  const runtime = new FakeRuntime((_text, sessionKey) => {
    turns++;
    h.planContinuation(sessionKey, { state: 'continue', next: 'Verify the next existing failing check' });
    return `New independently checkable base/candidate finding ${turns}`;
  });
  const h = new Harness({ runtime, progressEvidence: async () => 'unchanged-default-cwd',
    completionCheck: (current, reply, signal) => assessCompletion({ review: async () => { throw Error('unused'); } }, current, reply,
      { task: current.completionAnchor!.task }, signal, undefined, Date.now, strategy, undefined, 2000, env.registry,
      async () => ({ model: 'p/judge', backend: { review: async prompt => {
        assert.match(prompt, /HOST PROGRESS ACCOUNTING/);
        return JSON.stringify({ state: turns < 30 ? 'continue' : 'completed', next: 'Verify next existing failing check',
          acceptance: { contractVersion: current.doneContract!.version, criterionId: 'K0', observed: `Distinct verified finding ${turns}`, missing: 'Remaining original checks' },
          progress: { advanced: true, fingerprint: `verified-comparison-${turns}` } });
      } } }), true) });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  await h.accept({ id: 'operator', source: 'channel', sessionKey: key, text: 'Diagnose and verify all existing failures' });
  await h.drained();
  assert.equal(turns, 30); assert.equal(h.state(key).task?.state, 'completed');
  assert.equal(repetitions(h.state(key).task!), 0);
});

test("an uncertain cross-check reports the judge's own question, never the classifier's rationale", async t => {
  const env = await fixture(t, "done", 0.56);
  const diagnostics: unknown[] = [];
  await run(env.registry, async () => ({ model: "p/validator", backend: { review: async () =>
    '{"state":"uncertain","reason":"Welcher Tag ist mit heute gemeint?"}' } }), diagnostics);
  const detail = (diagnostics[0] as unknown[])[1] as { reason?: string; generated?: true };
  assert.equal(detail?.reason, "Welcher Tag ist mit heute gemeint?");
  assert.equal(detail?.generated, undefined);
  diagnostics.length = 0;
  await run(env.registry, async () => ({ model: "p/validator", backend: { review: async () => '{"state":"uncertain"}' } }), diagnostics);
  assert.equal(((diagnostics[0] as unknown[])[1] as { generated?: true }).generated, true, "no judge rationale: marked placeholder, never shown as a question");
});
