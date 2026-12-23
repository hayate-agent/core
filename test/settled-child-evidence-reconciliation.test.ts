import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { createHash } from "node:crypto";
import { createDoneContract } from "../src/done-contract.js";
import { Dispatcher } from "../src/dispatcher.js";
import { sequentialStrategy } from "../src/dispatcher-sequential.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel } from "./fakes.js";

for (const uncertain of [false, true]) test(`independent parent can steer only a verified retained stall, uncertain=${uncertain}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "retained-stall-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json"), key = "mem:room1", original = "Review and publish";
  const seed = new ExecutionStore(file); await seed.load();
  const { id } = await seed.submit(key, "review", original, "sequential", 1, { taskId: "parent", original, depth: 0 });
  const { token } = await seed.claim(id), route = { model: "reviewer" };
  await seed.intent(id, token!, `step:${id}:0:medium`, "unsafe", route);
  const reply = "Review input too large", contract = createDoneContract(original, `dispatch:${id}:step:0`);
  const report = createHash("sha256").update(JSON.stringify([reply, []])).digest("hex");
  await seed.checkpoint(id, token!, JSON.stringify({
    v: 1, plan: [{ task: original, reason: "review", role: "medium", evidence: "review result" }],
    outcomes: [], contracts: { 0: contract }, assessment: { index: 0, reply, tools: 0, evidence: [], attempts: 1,
      receipt: { report, criteria: contract.version, attempts: 1, invalid: 0, result: "continue" },
      session: `dispatch:${id}:${token}`, outcomeDigest: report, route, effectsUnknown: uncertain },
  }));
  await seed.fail(id, token!, "assessment-stalled");
  for (const event of seed.events()) await seed.ack(event.id);
  const store = new ExecutionStore(file); await store.load();
  const runtime = new FakeRuntime(), open = runtime.open.bind(runtime);
  const decision = { action: "decide", id, requestId: "base", decision: "Remote main now matches HEAD" };
  let assessments = 0, checked = false;
  const h = new Harness({ runtime, executionStore: store, completionCheck: async (_input, evidence) => {
    if (++assessments > 1) return { state: "blocked" };
    assert.equal(JSON.parse(evidence).executions[0].retainedReport, uncertain ? undefined : reply);
    return { state: "continue", next: "Reconcile the current base with the exact existing review" };
  } });
  // Keep the scheduler stopped; observe the durable handoff, not another worker.
  const dispatcher = new Dispatcher(store, sequentialStrategy({ store, harness: h } as never), 1, async () => {}, () => {});
  assert.equal(dispatcher.dispatchViews(key, [id])[id]?.reason, uncertain ? "effects_unknown" : "retained_assessment");
  runtime.open = async (...args) => {
    const session = await open(...args);
    session.prompt = async () => {
      for (const action of ["resume", "cancel", "answer"])
        await assert.rejects(h.guardWaitTool(key, "plugin_dispatch", { action, id }), /cannot replay or control/);
      if (uncertain) await assert.rejects(h.guardWaitTool(key, "plugin_dispatch", decision), /cannot replay or control/);
      else {
        await h.guardWaitTool(key, "plugin_dispatch", decision);
        await dispatcher.decide(key, id, decision.requestId, decision.decision);
      }
      checked = true;
      return "No replay";
    };
    return session;
  };
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  h.restoreSessions([{ key, task: { id: "parent", original, state: "active", depth: 0,
    preexistingUnscoped: [], recoveryEnrollment: "current" } }]);
  t.after(async () => { await h.stop(0); await dispatcher.stop(); });
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.ok(checked);
  const child = store.list()[0]!;
  assert.equal(child.status, uncertain ? "blocked" : "ready");
  assert.equal(child.decisions?.[0]?.state, uncertain ? undefined : "pending");
  assert.equal(child.token, undefined);
  assert.deepEqual(child.intent, seed.list()[0]!.intent);
});

for (const restored of [false, true]) test(`settled CI hold exposes its report and accepts scoped parent evidence, restored=${restored}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "settled-ci-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  let store = new ExecutionStore(file); await store.load();
  const original = "Integrate and deploy the requested change";
  const child = await store.submit("mem:room1", "integration", "Merge PR after CI succeeds", "sequential", 1,
    { taskId: "parent", original, depth: 0 });
  const claim = await store.claim(child.id);
  await store.intent(child.id, claim.token!, "integration", "unsafe");
  const report = "PR #201 head abc: required CI pending; no merge performed.";
  await store.settleIntent(child.id, claim.token!, "integration", report, "{}");
  await store.fail(child.id, claim.token!, "runtime-failure", {
    strategy: { name: "sequential", version: 1, reconcile: () => ({ action: "continue" }) },
    assessmentHold: { state: "waiting", step: 0 },
  });
  const other = await store.submit("mem:room1", "other", "Different mandate", "sequential", 1,
    { taskId: "other-parent", original: "Different mandate", depth: 0 });
  if (restored) { store = new ExecutionStore(file); await store.load(); }
  let runs = 0;
  const runtime = new FakeRuntime(); const open = runtime.open.bind(runtime);
  runtime.open = async (...args) => {
    const session = await open(...args);
    session.prompt = async () => {
      await h.guardWaitTool("mem:room1", "plugin_dispatch", { action: "decide", id: child.id,
        requestId: "ci-success", decision: "Fresh CI success for exact head abc; independently reassess before merge" });
      await assert.rejects(h.guardWaitTool("mem:room1", "plugin_dispatch", { action: "decide", id: other.id }), /cannot replay or control/);
      for (const action of ["resume", "cancel", "answer", "pause"])
        await assert.rejects(h.guardWaitTool("mem:room1", "plugin_dispatch", { action, id: child.id }), /cannot replay or control/);
      // Recording evidence is not a claim or execution grant. Strategy revalidation owns wake-up.
      await store.recordDecision("mem:room1", child.id, "ci-success", "CI success; independently reassess");
      assert.equal(store.list().find(e => e.id === child.id)!.status, "paused");
      assert.equal(store.list().find(e => e.id === child.id)!.token, undefined);
      // A newer manual pause changes the exact snapshot and revokes even evidence delivery.
      await store.control(child.id, "pause");
      await assert.rejects(h.guardWaitTool("mem:room1", "plugin_dispatch", { action: "decide", id: child.id }), /no longer matches/);
      runs++;
      return "New evidence recorded; no worker effects replayed";
    };
    return session;
  };
  let assessments = 0;
  const h = new Harness({ runtime, executionStore: store, completionCheck: async (_input, evidence) => {
    if (++assessments === 1) {
      const row = JSON.parse(evidence).executions.find((e: { id: string }) => e.id === child.id);
      assert.equal(row.settledEffect.result, report, "parent needs the actual bounded retained report, not only an internal key");
      assert.match(evidence, /scoped.*decision/i);
      return { state: "continue", next: "Read fresh exact-head CI evidence and record a scoped decision on the retained execution" };
    }
    return { state: "blocked" };
  } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  h.restoreSessions([{ key: "mem:room1", task: { id: "parent", original, state: "active", depth: 0,
    preexistingUnscoped: [], recoveryEnrollment: "current" } }]);
  t.after(() => h.stop(0));
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.equal(runs, 1);
  assert.equal(store.list().find(e => e.id === child.id)!.settledEffect?.result, report);
});
