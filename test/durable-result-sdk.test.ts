import assert from "node:assert/strict";
import { test } from "node:test";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { createBoundedReadTool } from "../src/runtime/bounded-read.js";
import { snapshotToolResult } from "../src/runtime/tool-result-recovery.js";
import { assertDurableResultFence, installDurableResultHook, persistToolDispatch } from "../src/runtime/pi.js";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test("SDK awaits durable transformed tool result before completing the call", async () => {
  const gate = deferred();
  const entered = deferred();
  let persisted: unknown;
  const agent = { afterToolCall: async () => ({ content: [{ type: "text" as const, text: "transformed" }] }), abort() { throw Error("unexpected abort"); } };
  const slot = { active: true, afterToolExecution: async (value: unknown) => { persisted = value; entered.release(); await gate.promise; } };
  installDurableResultHook(agent as never, slot);
  const tool = { name: "effect", label: "effect", description: "test", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text" as const, text: "raw" }], details: {} }) };
  let finished = false;
  const pending = runToolCall({ type: "toolCall", id: "call-1", name: "effect", arguments: {} }, { tools: [tool], assistantMessage: {} as never, context: { messages: [], tools: [tool], systemPrompt: "" }, afterToolCall: agent.afterToolCall }).then(result => { finished = true; return result; });
  await entered.promise;
  assert.equal(finished, false);
  assert.deepEqual(persisted, { callId: "call-1", name: "effect", result: { content: [{ type: "text", text: "transformed" }], details: {} }, isError: false });
  gate.release();
  const outcome = await pending;
  assert.equal(outcome.isError, false);
  assert.equal(outcome.result.content[0]?.type, "text");
  assert.equal((outcome.result.content[0] as { text: string }).text, "transformed");
});

test("SDK result is durably recorded and recoverable after reopening the execution store", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sdk-result-reload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file);
  await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "effect", {});
  let executions = 0;
  const agent = { afterToolCall: undefined, abort() { throw Error("unexpected abort"); } };
  const slot = { active: true, afterToolExecution: async ({ callId, name, result, isError }: any) => {
    await store.recordTurnToolResult("turn", "main", callId, name, result, isError);
  } };
  installDurableResultHook(agent as never, slot);
  const tool = { name: "effect", label: "effect", description: "test", parameters: Type.Object({}), execute: async () => {
    executions++;
    return { content: [{ type: "text" as const, text: "saved result" }], details: { marker: 1 } };
  } };
  await runToolCall({ type: "toolCall", id: "call", name: "effect", arguments: {} }, { tools: [tool], assistantMessage: {} as never, context: { messages: [], tools: [tool], systemPrompt: "" }, afterToolCall: (agent as any).afterToolCall });
  const reopened = new ExecutionStore(file);
  await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence?.calls[0]?.result, {
    content: { content: [{ type: "text", text: "saved result" }], details: { marker: 1 } }, isError: false,
  });
  assert.equal(executions, 1);
});

test("real SDK-backed read with undefined details persists and reloads", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "read-result-reload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "input.txt"), "real read content\n");
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file);
  await store.load();
  await store.beginTurn("turn", "main");
  await store.recordTurnToolDispatch("turn", "main", "call", "read", { path: "input.txt" });
  const read = createBoundedReadTool(dir);
  const actual = await read.execute("call", { path: "input.txt" }, undefined, undefined, {} as never);
  assert.ok(Object.hasOwn(actual.details!, "truncation"));
  assert.equal((actual.details as { truncation?: unknown }).truncation, undefined);
  const agent = { afterToolCall: undefined, abort() { throw Error("unexpected abort"); } };
  installDurableResultHook(agent as never, { active: true, afterToolExecution: async ({ callId, name, result, isError }) => {
    await store.recordTurnToolResult("turn", "main", callId, name, result, isError);
  } });
  const outcome = await runToolCall({ type: "toolCall", id: "call", name: "read", arguments: { path: "input.txt" } }, { tools: [read] as never, assistantMessage: {} as never, context: { messages: [], tools: [read] as never, systemPrompt: "" }, afterToolCall: (agent as any).afterToolCall });
  assert.equal(outcome.isError, false);
  const reopened = new ExecutionStore(file);
  await reopened.load();
  assert.deepEqual(reopened.turn("turn", "main")?.toolEvidence?.calls[0]?.result, { content: JSON.parse(JSON.stringify(actual)), isError: false });
});

test("result snapshot uses JSON undefined semantics but rejects other lossy values", () => {
  assert.deepEqual(snapshotToolResult({ a: undefined, nested: { b: undefined, c: 1 }, array: [undefined, { x: undefined }] }), { nested: { c: 1 }, array: [null, {}] });
  const cycle: any = {}; cycle.self = cycle;
  for (const value of [undefined, NaN, -0, Infinity, 1n, () => {}, Symbol(), cycle, new Date(), [, 1], { get x() { return 1; } }, { x: Symbol() }]) {
    assert.throws(() => snapshotToolResult(value), /Non-serializable/);
  }
});

test("a failing result transform fences the owner after an executed tool", async () => {
  let aborted = false, executions = 0, persisted = 0;
  const agent = { afterToolCall: async () => { throw Error("transform failure"); }, abort() { aborted = true; } };
  const slot = { active: true, resultPersistenceFailed: false, afterToolExecution: async () => { persisted++; } };
  installDurableResultHook(agent as never, slot);
  const tool = { name: "effect", label: "effect", description: "test", parameters: Type.Object({}), execute: async () => { executions++; return { content: [{ type: "text" as const, text: "done" }], details: {} }; } };
  const outcome = await runToolCall({ type: "toolCall", id: "transform-failure", name: "effect", arguments: {} }, { tools: [tool], assistantMessage: {} as never, context: { messages: [], tools: [tool], systemPrompt: "" }, afterToolCall: agent.afterToolCall });
  assert.equal(executions, 1);
  assert.equal(outcome.isError, true);
  assert.equal(persisted, 0);
  assert.equal(aborted, true);
  assert.equal(slot.resultPersistenceFailed, true);
  assert.throws(() => assertDurableResultFence(slot), /execution fenced/);
});

test("parallel SDK results remain fenced when one persistence operation fails", async () => {
  const bothEntered = deferred();
  const release = deferred();
  let entered = 0, aborted = 0;
  const saved: string[] = [];
  const agent = { afterToolCall: undefined, abort() { aborted++; } };
  const slot = { active: true, resultPersistenceFailed: false, afterToolExecution: async (value: { callId: string }) => {
    if (++entered === 2) bothEntered.release();
    await release.promise;
    if (value.callId === "failed") throw Error("disk failure");
    saved.push(value.callId);
  } };
  installDurableResultHook(agent as never, slot);
  const tool = { name: "effect", label: "effect", description: "test", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text" as const, text: "done" }], details: {} }) };
  const call = (id: string) => runToolCall({ type: "toolCall", id, name: "effect", arguments: {} }, { tools: [tool], assistantMessage: {} as never, context: { messages: [], tools: [tool], systemPrompt: "" }, afterToolCall: (agent as any).afterToolCall });
  const pending = Promise.all([call("failed"), call("saved")]);
  await bothEntered.promise;
  release.release();
  const [failed, succeeded] = await pending;
  assert.equal(failed.isError, true);
  assert.equal(succeeded.isError, false);
  assert.deepEqual(saved, ["saved"]);
  assert.equal(aborted, 1);
  assert.throws(() => assertDurableResultFence(slot), /execution fenced/);
});

test("result failure fences a dispatch already waiting for its durable write", async () => {
  const entered = deferred(), release = deferred();
  const slot = { active: true, resultPersistenceFailed: false, beforeToolDispatch: async () => { entered.release(); await release.promise; } };
  const pending = persistToolDispatch(slot, { callId: "later", name: "effect", input: {} });
  await entered.promise;
  slot.resultPersistenceFailed = true;
  release.release();
  assert.deepEqual(await pending, { block: true, reason: "Tool result persistence failed; execution fenced" });
  assert.deepEqual(await persistToolDispatch(slot, { callId: "next", name: "effect", input: {} }),
    { block: true, reason: "Tool result persistence failed; execution fenced" });
});

test("SDK hook failure fences the owner even though SDK converts the error", async () => {
  let aborted = false;
  const agent = { afterToolCall: undefined, abort() { aborted = true; } };
  const slot = { active: true, resultPersistenceFailed: false, afterToolExecution: async () => { throw Error("disk failure"); } };
  installDurableResultHook(agent as never, slot);
  const tool = { name: "effect", label: "effect", description: "test", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text" as const, text: "done" }], details: {} }) };
  const outcome = await runToolCall({ type: "toolCall", id: "call-2", name: "effect", arguments: {} }, { tools: [tool], assistantMessage: {} as never, context: { messages: [], tools: [tool], systemPrompt: "" }, afterToolCall: (agent as any).afterToolCall });
  assert.equal(outcome.isError, true);
  assert.equal(aborted, true);
  assert.equal(slot.resultPersistenceFailed, true);
  assert.throws(() => assertDurableResultFence(slot), /execution fenced/);
  assert.doesNotThrow(() => assertDurableResultFence({ active: false, resultPersistenceFailed: true }));
});
