import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ExecutionStore } from "../src/execution.js";
import type { RecoveryCall } from "../src/runtime/tool-result-recovery.js";
import { applyTranscriptRecovery, planTranscriptRecovery } from "../src/runtime/transcript-result-recovery.js";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (calls: Array<{ id: string; name: string; arguments: object }>) => ({ role: "assistant", content: [{ type: "text", text: "working" },
  ...calls.map(call => ({ type: "toolCall", ...call }))], api: "openai-completions", provider: "test", model: "m", usage, stopReason: "toolUse", timestamp: 1 }) as never;
const transcriptResult = (id: string, name: string, text: string, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name,
  content: [{ type: "text", text }], details: { n: text }, isError, timestamp: 2 }) as never;
const ledgerResult = (text: string) => ({ content: [{ type: "text", text }], details: { n: text } });

async function fixture(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "transcript-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "do it", timestamp: 0 });
  const store = new ExecutionStore(path.join(dir, "ledger.json"));
  await store.load();
  await store.beginTurn("turn", "main");
  // Exactly the ledger path used by the live hooks: dispatch write-ahead, then durable result.
  const settle = async (id: string, name: string, input: unknown, text: string, isError = false) => {
    await store.recordTurnToolDispatch("turn", "main", id, name, input);
    await store.recordTurnToolResult("turn", "main", id, name, ledgerResult(text), isError);
  };
  const evidence = async (): Promise<RecoveryCall[]> => {
    const reopened = new ExecutionStore(path.join(dir, "ledger.json"));
    await reopened.load();
    return structuredClone(reopened.turn("turn", "main")!.toolEvidence!.calls) as RecoveryCall[];
  };
  return { dir, manager, store, settle, evidence };
}

test("crash after durable results: missing results are appended once, fsynced and verified without re-execution", async t => {
  const { manager, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "a", name: "write", arguments: { x: 1 } }, { id: "b", name: "read", arguments: {} }]));
  await settle("a", "write", { x: 1 }, "wrote");
  await settle("b", "read", {}, "missing", true);
  const file = manager.getSessionFile()!;
  // Crash: a fresh process only sees the durable file and the durable ledger.
  const restored = SessionManager.open(file);
  const calls = await evidence();
  const plan = planTranscriptRecovery(restored, calls, 5)!;
  assert.deepEqual(plan.append.map(item => [item.toolCallId, item.isError, (item.content[0] as { text: string }).text]), [["a", false, "wrote"], ["b", true, "missing"]]);
  await applyTranscriptRecovery(restored, plan, calls);
  const reopened = SessionManager.open(file);
  const tail = reopened.getBranch().slice(-2).map(entry => (entry as { message: { toolCallId: string; details: unknown } }).message);
  assert.deepEqual(tail.map(item => [item.toolCallId, item.details]), [["a", { n: "wrote" }], ["b", { n: "missing" }]]);
  // Idempotent: a second recovery has nothing left to append.
  assert.deepEqual(planTranscriptRecovery(reopened, calls)?.append, []);
  assert.equal((await readFile(file, "utf8")).split("\n").filter(line => line.includes("\"toolResult\"")).length, 2);
});

test("an exact transcript prefix is kept and only the missing suffix is appended", async t => {
  const { manager, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "a", name: "write", arguments: {} }, { id: "b", name: "write", arguments: {} }]));
  await settle("a", "write", {}, "one");
  await settle("b", "write", {}, "two");
  manager.appendMessage(transcriptResult("a", "write", "one"));
  assert.deepEqual(planTranscriptRecovery(manager, await evidence())!.append.map(item => item.toolCallId), ["b"]);
  // A prefix that differs from the durable result is not bound.
  const { manager: other, settle: settle2, evidence: evidence2 } = await fixture(t);
  other.appendMessage(assistant([{ id: "a", name: "write", arguments: {} }, { id: "b", name: "write", arguments: {} }]));
  await settle2("a", "write", {}, "one");
  await settle2("b", "write", {}, "two");
  other.appendMessage(transcriptResult("a", "write", "different"));
  assert.equal(planTranscriptRecovery(other, await evidence2()), undefined);
});

test("restart after inference abort reuses the fully recorded tool batch", async t => {
  const { manager, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "a", name: "write", arguments: {} }]));
  await settle("a", "write", {}, "done");
  manager.appendMessage(transcriptResult("a", "write", "done"));
  manager.appendMessage({ role: "assistant", content: [], api: "openai-completions", provider: "test",
    model: "m", usage, stopReason: "aborted", errorMessage: "Request aborted", timestamp: 3 } as never);
  const restored = SessionManager.open(manager.getSessionFile()!);
  const calls = await evidence();
  const plan = planTranscriptRecovery(restored, calls);
  assert.ok(plan);
  assert.equal(plan.leafId, restored.getLeafId());
  assert.deepEqual(plan.append, []);
  assert.equal(planTranscriptRecovery(restored, [{ ...calls[0]!, state: "unknown" }]), undefined);
});

test("an abort marker cannot bypass incomplete tool evidence, but an undispatched partial tool call is not replayed",  async t => {
  const { manager, settle, evidence } = await fixture(t);
  const call = { id: "a", name: "write", arguments: {} };
  manager.appendMessage(assistant([call]));
  await settle("a", "write", {}, "done");
  const batchLeaf = manager.getLeafId()!;
  const aborted = { role: "assistant", content: [], api: "openai-completions", provider: "test", model: "m",
    usage, stopReason: "aborted", timestamp: 3 };
  manager.appendMessage(aborted as never);
  const calls = await evidence();
  assert.equal(planTranscriptRecovery(manager, calls), undefined);
  manager.branch(batchLeaf);
  manager.appendMessage(transcriptResult("a", "write", "done"));
  manager.appendMessage({ ...aborted, content: [{ type: "toolCall", id: "b", name: "write", arguments: {} }] } as never);
  assert.deepEqual(planTranscriptRecovery(manager, calls)?.append, []);
  // The incomplete assistant message itself is discarded by Pi, but any actual
  // dispatch recorded in the ledger still needs a bound, durable result.
  assert.equal(planTranscriptRecovery(manager, [...calls, { id: "b", name: "write", input: {}, state: "pending" }]), undefined);
  await settle("b", "write", {}, "unexpected effect");
  assert.equal(planTranscriptRecovery(manager, await evidence()), undefined);
});

test("unknown effects stay held: pending, unknown or unrecorded calls block recovery", async t => {
  const { manager, store, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "a", name: "write", arguments: {} }, { id: "b", name: "deploy", arguments: {} }]));
  await settle("a", "write", {}, "one");
  // Dispatched (possibly executed) but its result never crossed the durable barrier.
  await store.recordTurnToolDispatch("turn", "main", "b", "deploy", {});
  assert.equal(planTranscriptRecovery(manager, await evidence()), undefined);
  const calls = await evidence();
  assert.equal(planTranscriptRecovery(manager, calls.map(call => call.id === "b" ? { ...call, state: "unknown" as const } : call)), undefined);
  // A batch call missing from the ledger is never assumed effect-free.
  assert.equal(planTranscriptRecovery(manager, calls.filter(call => call.id === "a")), undefined);
});

test("a pending top-level call from an earlier batch of the turn blocks recovery", async t => {
  const { manager, store, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "old", name: "write", arguments: {} }]));
  await store.recordTurnToolDispatch("turn", "main", "old", "write", {});
  manager.appendMessage(transcriptResult("old", "write", "aborted", true));
  manager.appendMessage(assistant([{ id: "a", name: "read", arguments: {} }]));
  await settle("a", "read", {}, "one");
  assert.equal(planTranscriptRecovery(manager, await evidence()), undefined);
});

test("earlier batches bind only by an exact unique transcript result", async t => {
  const { manager, store, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "old", name: "write", arguments: {} }]));
  await store.recordTurnToolDispatch("turn", "main", "old/1", "write", {}, "old");
  await store.recordTurnToolEvent("turn", "main", { phase: "end", callId: "old/1", name: "write", parentToolCallId: "old" });
  await settle("old", "write", {}, "done");
  manager.appendMessage(transcriptResult("old", "write", "done"));
  manager.appendMessage(assistant([{ id: "a", name: "read", arguments: {} }]));
  await settle("a", "read", {}, "one");
  const calls = await evidence();
  assert.deepEqual(planTranscriptRecovery(manager, calls)!.append.map(item => item.toolCallId), ["a"]);
  const altered = calls.map(call => call.id === "old" ? { ...call, result: { content: ledgerResult("other"), isError: false } } : call);
  assert.equal(planTranscriptRecovery(manager, altered), undefined);
  for (const state of ["pending", "unknown"] as const)
    assert.equal(planTranscriptRecovery(manager, calls.map(call => call.id === "old/1" ? { ...call, state } : call)), undefined);
  assert.equal(planTranscriptRecovery(manager, calls.map(call => call.id === "old/1" ? { ...call, parentToolCallId: undefined } : call)), undefined);
});

test("a call ID reused by another assistant message in the branch is ambiguous", async t => {
  const { manager, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "call_0", name: "read", arguments: {} }]));
  manager.appendMessage(transcriptResult("call_0", "read", "earlier turn"));
  manager.appendMessage({ role: "user", content: "again", timestamp: 3 });
  manager.appendMessage(assistant([{ id: "call_0", name: "read", arguments: {} }]));
  await settle("call_0", "read", {}, "this turn");
  assert.equal(planTranscriptRecovery(manager, await evidence()), undefined);
});

test("nested codemode calls are covered only by their settled top-level parent", async t => {
  const { manager, store, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "p", name: "codemode", arguments: { code: "x" } }]));
  // Explicit linkage and a finished event are required before the durable parent
  // can cover nested work; a dispatch prefix on its own is not completion proof.
  await store.recordTurnToolDispatch("turn", "main", "p/1", "write", {}, "p");
  await store.recordTurnToolEvent("turn", "main", { phase: "end", callId: "p/1", name: "write", parentToolCallId: "p" });
  await settle("p", "codemode", { code: "x" }, "script done");
  assert.deepEqual(planTranscriptRecovery(manager, await evidence())!.append.map(item => item.toolCallId), ["p"]);
  const calls = await evidence();
  for (const state of ["pending", "unknown"] as const)
    assert.equal(planTranscriptRecovery(manager, calls.map(call => call.id === "p/1" ? { ...call, state } : call)), undefined);
  assert.equal(planTranscriptRecovery(manager, calls.map(call => call.id === "p/1" ? { ...call, parentToolCallId: undefined } : call)), undefined);
  // The interrupted script (parent unsettled) stays unknown: its nested effects are never replayed.
  assert.equal(planTranscriptRecovery(manager, calls.map(call => call.id === "p" ? { ...call, state: "pending" as const, result: undefined } : call)), undefined);
  // Nested evidence without a parent in this batch or a bound earlier batch is unattributable.
  assert.equal(planTranscriptRecovery(manager, [...calls, { id: "q/1", name: "write", state: "pending" }]), undefined);
});

test("only file-backed native transcripts ending in a tool-use message are bound", async t => {
  const { manager, settle, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "a", name: "write", arguments: {} }]));
  await settle("a", "write", {}, "one");
  const calls = await evidence();
  const memory = SessionManager.inMemory(manager.getCwd(), undefined, manager.getEntries() as never);
  assert.equal(memory.getSessionFile(), undefined);
  assert.equal(planTranscriptRecovery(memory, calls), undefined);
  manager.appendMessage(transcriptResult("a", "write", "one"));
  manager.appendMessage({ ...(assistant([]) as object), content: [{ type: "text", text: "done" }], stopReason: "stop" } as never);
  assert.equal(planTranscriptRecovery(manager, calls), undefined);
});

test("terminating durable results are not resumed and a moved transcript is refused", async t => {
  const { manager, store, evidence } = await fixture(t);
  manager.appendMessage(assistant([{ id: "a", name: "write", arguments: {} }]));
  await store.recordTurnToolDispatch("turn", "main", "a", "write", {});
  await store.recordTurnToolResult("turn", "main", "a", "write", { content: [], terminate: true }, false);
  assert.equal(planTranscriptRecovery(manager, await evidence()), undefined);
  const { manager: other, settle, evidence: evidence2 } = await fixture(t);
  other.appendMessage(assistant([{ id: "a", name: "write", arguments: {} }]));
  await settle("a", "write", {}, "one");
  const calls = await evidence2();
  const plan = planTranscriptRecovery(other, calls)!;
  other.appendMessage({ role: "user", content: "concurrent", timestamp: 4 });
  await assert.rejects(applyTranscriptRecovery(other, plan, calls), /changed after recovery planning/);
});
