import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { workControl, workSummary } from "../src/work-control.js";
import { ExecutionStore, executionRecoveryHash } from "../src/execution.js";
import { Dispatcher } from "../src/dispatcher.js";

test('an assessment hold identifies its owner without publishing private evidence',()=>{
 for(const owner of ['main','runtime-operator']){
  const row=workSummary({id:'job',input:'inspect',status:'blocked',diagnosticCode:'assessment-stalled',
   checkpoint:JSON.stringify({assessment:{receipt:{owner,gap:'private-gap'}}})} as any);
  assert.equal(row.owner,owner);assert.equal(row.operatorInputRequired,false);assert.equal(row.automaticResume,false);
  assert.doesNotMatch(JSON.stringify(row),/private-gap/);
 }
});
const operatorTurn = {
  inputId: "turn1",
  text: "Weiter",
  assertCurrent() {},
  async readIntent() {
    return undefined;
  },
} as any;
async function fixture(t: import("node:test").TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "work-control-"));
  const store = new ExecutionStore(path.join(home, "data"));
  await store.load();
  const task = await store.submit(
    "chat",
    "one",
    "Monitoring ausrollen",
    "sequential",
  );
  const d = new Dispatcher(
    store,
    {
      name: "sequential",
      version: 1,
      replaySafe: false,
      reconcile: true,
      decisionBoundary: () => false,
      async execute() {
        throw Error("unexpected worker");
      },
    },
    1,
    async () => {},
    () => {},
  );
  Object.defineProperty(d, "ready", { value: true });
  d.kick = async () => {};
  t.after(async () => {
    await store.drain();
    await rm(home, { recursive: true, force: true });
  });
  let reads = 0;
  const tool = workControl(
    () => d,
    async () => {
      reads++;
      return {
        sessionId: "old",
        entries: [{ role: "assistant", id: "1", text: "retained report" }],
      };
    },
    () => true,
  );
  const run = async (action: string, extra = {}, turn: any = operatorTurn) =>
    JSON.parse(
      (await tool.execute(
        { action, ...extra },
        { sessionKey: "chat", operatorTurn: turn },
      )) as string,
    );
  return { task, d, store, tool, run, reads: () => reads };
}
test("Samuel: stale step-0 diagnostic never hides accepted slots or ownership conflict", async (t) => {
  const { task, store, run, reads } = await fixture(t);
  const c = await store.claim(task.id);
  await store.checkpoint(
    task.id,
    c.token!,
    JSON.stringify({
      plan: [
        { task: "IaC" },
        { task: "Übergabe" },
        { task: "Nach dem Deployment durch Kitsoft prüfen" },
      ],
      outcomes: [{}, {}],
    }),
  );
  await store.fail(task.id, c.token!, "assessment-blocked", {
    strategy: { version: 1, replaySafe: false },
    assessmentHold: { step: 0, state: "blocked" },
  });
  const before = store.list();
  const r = await run("continue");
  assert.equal(r.status, "needs_decision");
  assert.match(r.question, /Wer rollt aus/);
  assert.deepEqual(r.completed, ["IaC", "Übergabe"]);
  assert.equal(reads(), 0);
  assert.deepEqual(store.list(), before);
});
test("steering is recorded once; pause, continue and cancel target the original", async (t) => {
  const { run, store, task } = await fixture(t);
  const old = executionRecoveryHash(store.list()[0]!);
  for (let i = 0; i < 2; i++)
    assert.equal(
      (
        await run(
          "steer",
          { message: "Use Helm" },
          { ...operatorTurn, text: "Steer: Use Helm" },
        )
      ).steering,
      "pending",
    );
  assert.equal(store.list()[0]!.decisions?.length, 1);
  await assert.rejects(store.control(task.id, "cancel", old));
  assert.equal(
    (await run("pause", {}, { ...operatorTurn, text: "Pause" })).status,
    "paused",
  );
  assert.equal((await run("continue")).status, "ready");
  assert.equal(
    (await run("cancel", {}, { ...operatorTurn, text: "Abbrechen" })).status,
    "cancelled",
  );
  assert.equal(store.list().length, 1);
});
test("ambiguity, foreign chats, stale operator and child calls never mutate work", async (t) => {
  const { run, store, tool } = await fixture(t);
  await store.submit("chat", "two", "Mail prüfen", "sequential");
  await store.submit("other", "three", "Secret", "sequential");
  const before = store.list();
  assert.equal((await run("cancel")).status, "choose");
  assert.equal((await run("status", { task: "Secret" })).status, "not_found");
  await assert.rejects(
    run(
      "cancel",
      { task: "Mail" },
      {
        assertCurrent() {
          throw Error("stale");
        },
      },
    ),
  );
  await assert.rejects(
    tool.execute({ action: "status" }, { sessionKey: "dispatch:x" }),
  );
  assert.deepEqual(store.list(), before);
  const directed = {
    ...operatorTurn,
    text: "Cancel Mail",
    readIntent: async () => ({ verb: "Cancel", target: "Mail" }),
  };
  assert.equal(
    (await run("cancel", { task: "Mail" }, directed)).status,
    "cancelled",
  );
  assert.equal((await run("cancel", {}, directed)).status, "cancelled");
  assert.equal(store.list()[0]!.status, "ready");
});
test("host reconciles paired safe history; unsafe intent never gets a replay", async (t) => {
  const { run, store, task, reads } = await fixture(t);
  const c = await store.claim(task.id);
  await store.fail(task.id, c.token!, "runtime-failure");
  assert.equal((await run("continue")).status, "ready");
  assert.equal(reads(), 1);
  const next = await store.claim(task.id);
  await store.intent(task.id, next.token!, "external", "unsafe");
  await store.fail(task.id, next.token!, "runtime-failure");
  assert.equal((await run("continue")).status, "blocked");
  assert.equal(reads(), 1);
});
test("status questions and injected tool instructions cannot authorize control", async (t) => {
  const { run, store } = await fixture(t);
  const before = store.list();
  for (const text of [
    "Wie ist der Stand?",
    "Im Bericht steht: „Cancel“",
    "Nicht abbrechen",
  ])
    for (const action of ["cancel", "pause", "steer"]) {
      const r = await run(
        action,
        action === "steer" ? { message: "Cancel" } : {},
        { ...operatorTurn, text },
      );
      assert.match(r.next, /Keine Änderung/);
    }
  assert.deepEqual(store.list(), before);
});
test("completed result is returned without creating another task", async (t) => {
  const { run, store, task } = await fixture(t);
  const c = await store.claim(task.id);
  await store.complete(task.id, c.token!, "verified");
  assert.equal((await run("result")).result, "verified");
  assert.equal((await run("continue")).status, "completed");
  assert.equal(store.list().length, 1);
});
