import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness, type DurableTask } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";

test("semantic recovery uncertainty cannot poll forever by rephrasing the same question", async () => {
  let now = 1000, assessments = 0;
  const task: DurableTask = { id: "retained", original: "Weiter", state: "active", depth: 0,
    recoveryRetry: { attempts: 68, nextAt: 0, diagnostic: "inconclusive", detail: { cause: "uncertain", reason: "Which original task?" } } };
  const create = (saved = task) => {
    const h = new Harness({ runtime: new FakeRuntime(() => assert.fail("no working replay")), now: () => now,
      completionCheck: async (_input, _reply, _signal, diagnostic) => {
        assessments++;
        diagnostic?.("inconclusive", { cause: "uncertain", reason: `Please identify the original task (${assessments})` });
        return undefined;
      } });
    h.restoreSessions([{ key: "mem:room1", task: saved }]); h.onStateChange = async () => {};
    return h;
  };
  const h = create();
  try {
    await h.recoverTasks();
    const retained = h.state("mem:room1").task!;
    assert.equal(retained.state, "blocked");
    assert.equal(assessments, 0, "legacy exhausted uncertainty does not purchase another inference");
    assert.equal(retained.original, "Weiter");
    assert.equal(retained.recoveryRetry?.attempts, 68, "retain diagnosis, not a budget reset");
    now += 86400000;
    await h.recoverTasks(); await h.tick();
    assert.equal(assessments, 0);
    const restored = create(structuredClone(retained));
    try { await restored.recoverTasks(); await restored.tick(); assert.equal(assessments, 0); }
    finally { await restored.stop(0); }
  } finally { await h.stop(0); }
});

for (const diagnostic of ["technical", "invalid_response", "unavailable"] as const) {
  test(`${diagnostic}: retained assessment retries with backoff after restart, never arithmetic termination`, async () => {
    let assessments = 0;
    const h = new Harness({ runtime: new FakeRuntime(() => assert.fail("no working replay")),
      completionCheck: async () => { assessments++; return undefined; } });
    const key = "mem:room1";
    h.restoreSessions([{ key, task: { id: "exhausted", original: "Retain original result", state: "active", depth: 0,
      recoveryRetry: { attempts: 68, nextAt: 0, diagnostic } } }]);
    h.onStateChange = async () => {};
    try {
      await h.recoverTasks(); await h.tick();
      const task = h.state(key).task!;
      assert.equal(assessments, 1);
      assert.equal(task.state, "active");
      assert.equal(task.termination, undefined);
      assert.equal(task.recoveryRetry?.attempts, 69);
      assert.ok(task.recoveryRetry!.nextAt > Date.now());
      assert.equal(task.recoveryAdmission, undefined);
      assert.equal(h.pendingInputs().length, 0);
    } finally { await h.stop(0); }
  });
}

test("new semantic uncertainty has a finite three-assessment backoff, even with changing wording", async () => {
  let now = 1000, assessments = 0;
  const h = new Harness({ runtime: new FakeRuntime(), now: () => now,
    completionCheck: async (_input, _reply, _signal, diagnostic) => {
      assessments++; diagnostic?.("inconclusive", { cause: "uncertain", reason: `Unclear task wording ${assessments}` }); return undefined;
    } });
  h.restoreSessions([{ key: "mem:room1", task: { id: "retained", original: "Verify result", state: "active", depth: 0 } }]);
  h.onStateChange = async () => {};
  try {
    for (let i = 0; i < 5; i++) {
      await h.recoverTasks();
      now = (h.state("mem:room1").task?.recoveryRetry?.nextAt ?? now) + 3600001;
    }
    assert.equal(assessments, 3);
    assert.equal(h.state("mem:room1").task?.state, "blocked");
    assert.equal(h.pendingInputs().length, 0);
  } finally { await h.stop(0); }
});
