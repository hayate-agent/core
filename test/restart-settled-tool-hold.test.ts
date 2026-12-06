import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness, RECOVERY_CONTINUATION_PROMPT } from "../src/harness.js";
import { FakeRuntime, FakeSession } from "./fakes.js";

test("restart does not replay a settled tool result without a proven hook boundary", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "restart-settled-hold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.markTurnEffectsBegun("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "external-effect", {});
  await store.recordTurnToolResult("turn", "main", "call", "external-effect", [{ type: "text", text: "done" }], false);
  const reopened = new ExecutionStore(file); await reopened.load();
  // Retain the settled ledger entry for inspection rather than racing inbox acknowledgement.
  reopened.acknowledgeTurn = async () => {};
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue" });
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "original", executionTurnId: "turn", started: true }]);
  const state = harness.state("main");
  harness.releaseRestored();
  for (let i = 0; i < 100 && state.queue.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(state.queue.length, 0);
  assert.equal(runtime.opened.length, 0, "neither prompt nor tool may be replayed");
  const final = new ExecutionStore(file); await final.load();
  assert.equal(final.turn("turn", "main")?.state, "settled");
  assert.equal(final.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "settled");
  await harness.stop(1000, 1000);
});

test("restored harness verifies its retained binding and holds the unproven hook boundary", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "restart-bound-hold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "main");
  await store.markTurnEffectsBegun("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "effect", {});
  await store.recordTurnToolResult("turn", "main", "call", "effect", [{ type: "text", text: "done" }], false);
  const reopened = new ExecutionStore(file); await reopened.load();
  let verified = 0, recovered = 0;
  const runtime = new FakeRuntime();
  runtime.open = async (key, options = {}) => {
    assert.equal(options.sessionId, "bound-id");
    const session = new FakeSession(key, () => { throw Error("must not prompt"); });
    return Object.assign(session, {
      verifyRecoveryTurn: (id: string, owner: string, binding: { sessionFile: string }) => {
        verified++; return id === "turn" && owner === "main" && binding.sessionFile === "/bound";
      },
      recoveryHookBoundaryProven: () => false,
      recoverInterruptedResults: async (_turn: unknown, owner: { boundSessionFile?: string; hookBoundaryProven: boolean }) => {
        recovered++; assert.equal(owner.boundSessionFile, "/bound"); assert.equal(owner.hookBoundaryProven, false);
        return { action: "hold", reason: "hook-boundary-unproven" };
      },
    });
  };
  const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue" });
  const input = { source: "channel" as const, sessionKey: "main", text: "original", executionTurnId: "turn", started: true,
    recoverySession: { sessionId: "bound-id", sessionFile: "/bound" } };
  harness.restorePending([input]);
  const state = harness.state("main"); harness.releaseRestored();
  for (let i = 0; i < 100 && state.queue.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(state.queue.length, 0); assert.equal(verified, 1); assert.equal(recovered, 1);
  await harness.stop(1000, 1000);
});

async function boundRestart(t: { after(fn: () => unknown): void }, options: { proven: boolean; attach: boolean; answer?: () => string; replays?: number; noRecoveryAdmission?: boolean; denyRecoveryAdmission?: boolean; sessionKey?: string }) {
  const key = options.sessionKey ?? "main";
  const dir = await mkdtemp(path.join(os.tmpdir(), "restart-bound-continue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", key);
  await store.markTurnEffectsBegun("turn", key);
  await store.recordTurnToolDispatch("turn", key, "call", "effect", {});
  await store.recordTurnToolResult("turn", key, "call", "effect", [{ type: "text", text: "done" }], false);
  const reopened = new ExecutionStore(file); await reopened.load();
  reopened.acknowledgeTurn = async () => {};
  const sessions: FakeSession[] = []; const owners: Array<{ hookBoundaryProven: boolean }> = [];
  let beforeTurn = 0, recoveryAdmission = 0;
  const runtime = new FakeRuntime();
  runtime.open = async (key, open = {}) => {
    assert.equal(open.sessionId, "bound-id");
    const session = Object.assign(new FakeSession(key, options.answer ?? (() => "continued")), {
      status: () => ({ sessionId: "bound-id", busy: false, messages: 0 }),
      verifyRecoveryTurn: () => true,
      recoveryHookBoundaryProven: () => options.proven,
      recoverInterruptedResults: async (_turn: unknown, owner: { hookBoundaryProven: boolean }) => {
        owners.push(owner);
        return options.attach && owner.hookBoundaryProven ? { action: "attach" } : { action: "hold", reason: "hook-boundary-unproven" };
      },
    });
    sessions.push(session);
    return session;
  };
  const harness = new Harness({ runtime, executionStore: reopened, tickMs: 60_000, busyMode: "queue", beforeTurn: async () => { beforeTurn++; },
    ...(options.noRecoveryAdmission ? {} : { beforeRecoveryContinuation: async () => { recoveryAdmission++; if (options.denyRecoveryAdmission) throw Error("denied"); } }) });
  const input = { source: "channel" as const, sessionKey: key, text: "original", executionTurnId: "turn", started: true,
    replays: options.replays, recoverySession: { sessionId: "bound-id", sessionFile: "/bound" } };
  harness.restorePending([input]);
  const state = harness.state(key); harness.releaseRestored();
  for (let i = 0; i < 150 && (state.queue.length || state.running); i++) await new Promise(resolve => setTimeout(resolve, 20));
  await harness.stop(1000, 1000);
  return { sessions, owners, beforeTurn, recoveryAdmission, state, turn: reopened.turn("turn", key) };
}

test("proven boundary continues the same durable turn on the bound transcript without re-dispatch", async t => {
  const { sessions, owners, beforeTurn, recoveryAdmission, state, turn } = await boundRestart(t, { proven: true, attach: true });
  assert.equal(state.queue.length, 0);
  assert.equal(sessions.length, 1, "the verified recovery session is the continuation session");
  assert.deepEqual(owners.map(owner => owner.hookBoundaryProven), [true]);
  assert.deepEqual(sessions[0]!.prompts, [RECOVERY_CONTINUATION_PROMPT], "continuation, never the original input");
  assert.equal(recoveryAdmission, 1, "fresh non-reserving admission still authorizes the new inference");
  assert.equal(beforeTurn, 0, "the completed reserving beforeTurn of the same turn is not repeated");
  assert.equal(turn?.state, "settled");
  assert.deepEqual(turn?.toolEvidence?.calls.map(call => `${call.id}:${call.state}`), ["call:settled"]);
});

test("unproven runtime boundary is never claimed and the turn is held", async t => {
  const { sessions, owners, beforeTurn, turn } = await boundRestart(t, { proven: false, attach: true });
  assert.deepEqual(owners.map(owner => owner.hookBoundaryProven), [false]);
  assert.deepEqual(sessions.flatMap(session => session.prompts), []);
  assert.equal(beforeTurn, 0);
  assert.equal(turn?.state, "settled");
});

test("exhausted restart budget holds instead of continuing again", async t => {
  const { sessions, owners, turn } = await boundRestart(t, { proven: true, attach: true, replays: Harness.MAX_REPLAYS + 1 });
  assert.deepEqual(owners.map(owner => owner.hookBoundaryProven), [false]);
  assert.deepEqual(sessions.flatMap(session => session.prompts), []);
  assert.equal(turn?.state, "settled");
});

test("a host with reserving beforeTurn but no fresh recovery admission holds the turn", async t => {
  const { sessions, owners, beforeTurn, recoveryAdmission, turn } = await boundRestart(t, { proven: true, attach: true, noRecoveryAdmission: true });
  assert.deepEqual(owners.map(owner => owner.hookBoundaryProven), [false]);
  assert.deepEqual(sessions.flatMap(session => session.prompts), []);
  assert.equal(beforeTurn + recoveryAdmission, 0);
  assert.equal(turn?.state, "settled");
});

test("a failing fresh recovery admission never continues the turn", async t => {
  const { sessions, owners, beforeTurn, recoveryAdmission, turn } = await boundRestart(t, { proven: true, attach: true, denyRecoveryAdmission: true });
  assert.deepEqual(owners.map(owner => owner.hookBoundaryProven), [true]);
  assert.equal(recoveryAdmission, 1);
  assert.equal(beforeTurn, 0, "a denied continuation never falls back to the reserving beforeTurn");
  assert.deepEqual(sessions.flatMap(session => session.prompts), []);
  assert.notEqual(turn?.state, "running");
});

test("improvement work is never continued past its durable window/budget reservation", async t => {
  const { sessions, owners, beforeTurn, recoveryAdmission } = await boundRestart(t, { proven: true, attach: true, sessionKey: "improvement:nightly" });
  assert.deepEqual(owners.map(owner => owner.hookBoundaryProven), [false]);
  assert.deepEqual(sessions.flatMap(session => session.prompts), []);
  assert.equal(beforeTurn + recoveryAdmission, 0);
});
