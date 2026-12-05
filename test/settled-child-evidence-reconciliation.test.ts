import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel } from "./fakes.js";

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
