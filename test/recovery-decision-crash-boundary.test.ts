import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ExecutionStore } from "../src/execution.js";
import { installDurableResultHook, persistToolDispatch } from "../src/runtime/pi.js";
import { decideTranscriptRecovery } from "../src/runtime/recovery-decision.js";
import { applyTranscriptRecovery } from "../src/runtime/transcript-result-recovery.js";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const toolUse = (calls: Array<{ id: string; arguments: object }>) => ({ role: "assistant", content: [{ type: "text", text: "working" },
  ...calls.map(call => ({ type: "toolCall", name: "effect", ...call }))], api: "openai-completions", provider: "test", model: "m", usage, stopReason: "toolUse", timestamp: 1 }) as never;

/** Live owner up to the crash boundary: the native transcript holds the assistant
 * tool-use message (its message_end), each call runs through the real SDK tool path
 * with the production dispatch write-ahead and durable result hook, and the process
 * dies before the toolResult message_end reaches the session file. */
async function crashAfterDurableResults(t: { after(fn: () => unknown): void }, ids: string[], opts: { lostResult?: string } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "recovery-crash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, "ledger.json");
  const store = new ExecutionStore(ledger);
  await store.load();
  await store.beginTurn("turn", "main");
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "do it", timestamp: 0 });
  manager.appendMessage(toolUse(ids.map(id => ({ id, arguments: { id } }))));
  const executions: string[] = [];
  const tool = { name: "effect", label: "effect", description: "test", parameters: Type.Object({ id: Type.String() }),
    execute: async (callId: string) => { executions.push(callId); return { content: [{ type: "text" as const, text: `done ${callId}` }], details: { callId } }; } };
  const slot = { active: true, resultPersistenceFailed: false,
    beforeToolDispatch: async ({ callId, name, input }: { callId: string; name: string; input: unknown }) => store.recordTurnToolDispatch("turn", "main", callId, name, input),
    afterToolExecution: async ({ callId, name, result, isError }: { callId: string; name: string; result: unknown; isError: boolean }) => {
      if (callId === opts.lostResult) throw Error("crash before durable result");
      await store.recordTurnToolResult("turn", "main", callId, name, result, isError);
    } };
  const agent = { afterToolCall: undefined, abort() {} };
  installDurableResultHook(agent as never, slot);
  for (const id of ids) {
    const denied = await persistToolDispatch(slot, { callId: id, name: "effect", input: { id } });
    assert.equal(denied, undefined);
    await runToolCall({ type: "toolCall", id, name: "effect", arguments: { id } }, { tools: [tool], assistantMessage: {} as never,
      context: { messages: [], tools: [tool], systemPrompt: "" }, afterToolCall: (agent as { afterToolCall: never }).afterToolCall });
  }
  const file = manager.getSessionFile()!;
  // Crash: only durable files survive. Reopen both from disk in a "new process".
  const reopened = new ExecutionStore(ledger);
  await reopened.load();
  return { dir, file, store: reopened, session: SessionManager.open(file), executions };
}
const owner = (file: string, extra: Partial<{ turnId: string; sessionKey: string; hookBoundaryProven: boolean }> = {}) =>
  ({ turnId: "turn", sessionKey: "main", boundSessionFile: file, hookBoundaryProven: true, ...extra });

test("crash between durable ledger result and toolResult message_end: exact batch is attached once, nothing re-executed", async t => {
  const { file, store, session, executions } = await crashAfterDurableResults(t, ["a", "b"]);
  assert.deepEqual(executions, ["a", "b"]);
  const decision = decideTranscriptRecovery(store.turn("turn", "main"), owner(file), session, 5);
  assert.equal(decision.action, "attach");
  if (decision.action !== "attach") return;
  assert.deepEqual(decision.plan.append.map(r => [r.toolCallId, r.content, r.isError]),
    [["a", [{ type: "text", text: "done a" }], false], ["b", [{ type: "text", text: "done b" }], false]]);
  await applyTranscriptRecovery(session, decision.plan, decision.evidence);
  const after = SessionManager.open(file).getBranch().map(e => e.type === "message" ? (e.message as { role: string }).role : e.type);
  assert.deepEqual(after.slice(-3), ["assistant", "toolResult", "toolResult"]);
  // A second restart sees the completed batch: nothing more to attach, no duplicates.
  const again = decideTranscriptRecovery(store.turn("turn", "main"), owner(file), SessionManager.open(file), 6);
  assert.equal(again.action, "attach");
  if (again.action === "attach") assert.equal(again.plan.append.length, 0);
  assert.deepEqual(executions, ["a", "b"]);
});

test("crash after the effect but before its durable result: held, transcript and ledger unchanged, no replay", async t => {
  const { file, store, session, executions } = await crashAfterDurableResults(t, ["a"], { lostResult: "a" });
  assert.deepEqual(executions, ["a"]);
  assert.equal(store.turn("turn", "main")?.toolEvidence?.calls[0]?.state, "pending");
  const before = await readFile(file, "utf8");
  assert.deepEqual(decideTranscriptRecovery(store.turn("turn", "main"), owner(file), session), { action: "hold", reason: "batch-unproven" });
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(executions, ["a"]);
});

test("partially durable batch (one result settled, one pending) is held as a whole", async t => {
  // Second call of the same assistant batch executed, but its result never became durable.
  const { file, store, session, executions } = await crashAfterDurableResults(t, ["a", "b"], { lostResult: "b" });
  assert.deepEqual(store.turn("turn", "main")?.toolEvidence?.calls.map(c => c.state), ["settled", "pending"]);
  assert.deepEqual(decideTranscriptRecovery(store.turn("turn", "main"), owner(file), session), { action: "hold", reason: "batch-unproven" });
  assert.deepEqual(executions, ["a", "b"]);
});

test("ownership, session binding and hook boundary are required; each ambiguity is held without writing", async t => {
  const { dir, file, store, session, executions } = await crashAfterDurableResults(t, ["a"]);
  const turn = store.turn("turn", "main");
  const before = await readFile(file, "utf8");
  const hold = (reason: string) => ({ action: "hold", reason });
  assert.deepEqual(decideTranscriptRecovery(undefined, owner(file), session), hold("turn-missing"));
  assert.deepEqual(decideTranscriptRecovery(turn, owner(file, { turnId: "other" }), session), hold("turn-owner-mismatch"));
  assert.deepEqual(decideTranscriptRecovery(turn, owner(file, { sessionKey: "worker" }), session), hold("turn-owner-mismatch"));
  assert.deepEqual(decideTranscriptRecovery(turn, { turnId: "turn", sessionKey: "main", hookBoundaryProven: true }, session), hold("session-unbound"));
  assert.deepEqual(decideTranscriptRecovery(turn, owner(path.join(dir, "other.jsonl")), session), hold("session-mismatch"));
  assert.deepEqual(decideTranscriptRecovery(turn, owner(file), SessionManager.inMemory(dir)), hold("session-mismatch"));
  assert.deepEqual(decideTranscriptRecovery(turn, owner(file, { hookBoundaryProven: false }), session), hold("hook-boundary-unproven"));
  assert.deepEqual(decideTranscriptRecovery(turn && { ...turn, stopped: true }, owner(file), session), hold("turn-stopped"));
  assert.deepEqual(decideTranscriptRecovery(turn && { ...turn, runRejectedAt: 1 }, owner(file), session), hold("run-rejected"));
  assert.deepEqual(decideTranscriptRecovery(turn && { ...turn, takeoverTaskId: "task" }, owner(file), session), hold("turn-taken-over"));
  assert.deepEqual(decideTranscriptRecovery(turn && { ...turn, state: "settled" }, owner(file), session), hold("turn-not-running"));
  assert.deepEqual(decideTranscriptRecovery(turn && { ...turn, preEffect: true }, owner(file), session), hold("pre-effect"));
  assert.deepEqual(decideTranscriptRecovery(turn && { ...turn, toolEvidence: undefined }, owner(file), session), hold("no-tool-evidence"));
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(executions, ["a"]);
});

test("initial generation recovery needs the bound prompt and refuses a completed answer or any tool evidence", async t => {
  const { dir, store } = await crashAfterDurableResults(t, ["a"]);
  const turn = store.turn("turn", "main")!;
  const manager = SessionManager.create(dir, dir);
  const file = manager.getSessionFile()!;
  const caller = { ...owner(file), allowGenerationResume: true };
  const noCalls = { ...turn, toolEvidence: { coverage: "unknown" as const, calls: [] } };
  const decide = () => decideTranscriptRecovery(noCalls, caller, manager);
  manager.appendCustomEntry("harness-turn-binding-v1", { turnId: "turn", sessionKey: "main" });
  assert.deepEqual(decide(), { action: "hold", reason: "no-tool-evidence" });
  manager.appendMessage({ role: "user", content: "original request", timestamp: 0 });
  const request = manager.getLeafId()!;
  assert.deepEqual(decide(), { action: "resume-generation" });
  assert.deepEqual(decideTranscriptRecovery(noCalls, owner(file), manager), { action: "hold", reason: "no-tool-evidence" });
  for (const stopReason of ["stop", "toolUse"] as const) {
    manager.branch(request);
    manager.appendMessage({ ...toolUse([{ id: "a", arguments: {} }]) as object, stopReason } as never);
    assert.deepEqual(decide(), { action: "hold", reason: "no-tool-evidence" });
  }
  manager.branch(request);
  manager.appendMessage({ ...toolUse([{ id: "a", arguments: {} }]) as object, stopReason: "aborted" } as never);
  assert.deepEqual(decide(), { action: "resume-generation" });
  assert.deepEqual(decideTranscriptRecovery(turn, caller, manager), { action: "hold", reason: "batch-unproven" });
});

test("a later batch on the transcript or a reused call ID from another turn is held", async t => {
  const { file, store, session, executions } = await crashAfterDurableResults(t, ["a"]);
  // Boundary moved: a later assistant tool-use batch the ledger does not cover.
  session.appendMessage(toolUse([{ id: "z", arguments: { id: "z" } }]));
  assert.deepEqual(decideTranscriptRecovery(store.turn("turn", "main"), owner(file), session), { action: "hold", reason: "batch-unproven" });
  // Reused provider ID "a" in another assistant message of the branch.
  const { file: file2, store: store2, session: session2 } = await crashAfterDurableResults(t, ["a"]);
  session2.appendMessage({ role: "user", content: "next", timestamp: 3 });
  session2.appendMessage(toolUse([{ id: "a", arguments: { id: "a" } }]));
  assert.deepEqual(decideTranscriptRecovery(store2.turn("turn", "main"), owner(file2), session2), { action: "hold", reason: "batch-unproven" });
  assert.deepEqual(executions, ["a"]);
});
