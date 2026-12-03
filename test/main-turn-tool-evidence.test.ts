import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";
import type { TurnEvent } from "../src/types.js";
import { persistToolDispatch } from "../src/runtime/pi.js";

test("observed concurrent calls survive reload without claiming complete coverage or clearing stops", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolEvent("turn", "main");
  await Promise.all([
    store.recordTurnToolEvent("turn", "main", { phase: "start", callId: "a", name: "first" }),
    store.recordTurnToolEvent("turn", "main", { phase: "start", callId: "b", name: "second" }),
  ]);
  await store.recordTurnToolEvent("turn", "main", { phase: "end", callId: "a", name: "first" });
  await store.recordTurnToolEvent("turn", "main", { phase: "end", callId: "orphan", name: "third" });
  await store.recordTurnToolEvent("turn", "main", { phase: "start", name: "unidentified" });
  await store.stopTurn("turn", "main");
  await store.recordTurnRunRejection("turn", "main", 123);
  const reopened = new ExecutionStore(file); await reopened.load();
  const turn = reopened.turn("turn", "main")!;
  assert.equal(turn.stopped, true);
  assert.equal(turn.runRejectedAt, 123);
  assert.equal(turn.state, "running");
  assert.deepEqual(turn.toolEvidence, { coverage: "unknown", calls: [
    { id: "a", name: "first", state: "settled" },
    { id: "b", name: "second", state: "pending" },
    { id: "orphan", name: "third", state: "unknown" },
  ] });
  await assert.rejects(reopened.recordTurnToolEvent("turn", "other", { phase: "end", callId: "b", name: "second" }), /Unknown running turn/);
});

test("monitor drains observed tool events before a rejected turn returns", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-tools-monitor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  const harness = new Harness({ runtime: new FakeRuntime(), executionStore: store });
  const internals = harness as unknown as {
    runTurn: (s: object, input: object) => Promise<void>;
    runMonitoredMainTurn: (s: object, input: object, history: string) => Promise<void>;
    mainTurnToolEvidence: WeakMap<object, (event: Extract<TurnEvent, { type: "tool" }>) => void>;
  };
  const input = { executionTurnId: "turn" };
  internals.runTurn = async (_s, current) => {
    const observe = internals.mainTurnToolEvidence.get(current)!;
    observe({ type: "tool", phase: "start", name: "write", callId: "1" });
    observe({ type: "tool", phase: "end", name: "write", callId: "1" });
    observe({ type: "tool", phase: "start", name: "other", callId: "2" });
    throw Error("interrupted");
  };
  await assert.rejects(internals.runMonitoredMainTurn({ key: "main" }, input, ""), /interrupted/);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence, { coverage: "unknown", calls: [
    { id: "1", name: "write", state: "settled" }, { id: "2", name: "other", state: "pending" },
  ] });
  assert.equal(typeof reopened.turn("turn", "main")?.runRejectedAt, "number");
});

test("dispatch hook awaits durable identity and blocks on failed persistence", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-tools-barrier-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let executed = false;
  const slot = { active: true, beforeToolDispatch: async ({ callId, name }: { callId: string; name: string }) => {
    await gate;
    await store.recordTurnToolDispatch("turn", "main", callId, name);
  } };
  const run = persistToolDispatch(slot, { callId: "call", name: "write" }).then(result => { if (!result) executed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executed, false);
  release(); await run;
  assert.equal(executed, true);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence, { coverage: "unknown", calls: [{ id: "call", name: "write", state: "pending" }] });
  const denied = await persistToolDispatch({ active: true, beforeToolDispatch: async () => { throw Error("disk"); } }, { callId: "x", name: "write" });
  assert.equal(denied?.block, true);
  await assert.rejects(reopened.recordTurnToolDispatch("turn", "wrong", "x", "write"), /Unknown running turn/);
});
