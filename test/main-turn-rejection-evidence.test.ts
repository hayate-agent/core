import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";

test("rejected run evidence persists without clearing the stop or settling the owner", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-rejection-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.stopTurn("turn", "main");
  await store.recordTurnRunRejection("turn", "main", 123);
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main"), {
    id: "turn", sessionKey: "main", state: "running", stopped: true, runRejectedAt: 123,
  });
  await assert.rejects(reopened.recordTurnRunRejection("turn", "other", 124), /Unknown running turn/);
  await assert.rejects(reopened.recordTurnRunRejection("turn", "main", NaN), /Invalid turn rejection marker/);
  await reopened.settleTurn("turn", "main", { outbox: [], consumed: [] });
  await assert.rejects(reopened.recordTurnRunRejection("turn", "main", 125), /Unknown running turn/);
});

test("a retained rejected turn is not replayed by a later pump, including after reload and stop", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-rejection-hold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnRunRejection("turn", "main", 123);
  const reopened = new ExecutionStore(file); await reopened.load();
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue" });
  const state = harness.state("main");
  const input = { source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn", started: true };
  state.queue.push(input);
  const internals = harness as unknown as { pump: (s: object) => Promise<void> };
  await internals.pump(state);
  assert.equal(runtime.opened.length, 0);
  await reopened.stopTurn("turn", "main");
  await internals.pump(state);
  assert.deepEqual(state.queue, [input]);
  assert.equal(runtime.opened.length, 0);
  assert.equal(reopened.turn("turn", "main")?.stopped, true);
  assert.equal(reopened.turn("turn", "main")?.state, "running");
});

test("monitor records an actual rejected run without starting a replacement", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-monitor-rejection-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  await store.beginTurn("turn", "main");
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue" });
  const internals = harness as unknown as {
    runTurn: () => Promise<void>;
    runMonitoredMainTurn: (s: object, input: object, history: string) => Promise<void>;
  };
  internals.runTurn = async () => { throw Error("run rejected"); };
  await assert.rejects(internals.runMonitoredMainTurn({ key: "main" }, { executionTurnId: "turn" }, ""), /run rejected/);
  assert.equal(store.turn("turn", "main")?.state, "running");
  assert.equal(typeof store.turn("turn", "main")?.runRejectedAt, "number");
  assert.equal(runtime.opened.length, 0);
});
