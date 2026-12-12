import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { ExecutionStore } from "../src/execution.js";
import { blockDispatched } from "../src/runtime/pi.js";

for (const reason of ["guard denied", "final guard denied", "effect was denied by the operator", ""]) {
  test(`blocked SDK call persists matching result and is not unknown: ${reason || "empty reason"}`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "guard-block-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "ledger.json");
    const store = new ExecutionStore(file); await store.load();
    const order = await store.enrollTask("chat:a", "task-a", "A", "a", "operator");
    await store.beginTurn("turn", "chat:a", undefined, undefined, false, order);
    await store.recordTurnToolDispatch("turn", "chat:a", "call", "effect", {});
    let executions = 0, afterCalls = 0;
    const slot = { active: true, afterToolExecution: async ({ callId, name, result, isError }: any) => {
      await store.recordTurnToolResult("turn", "chat:a", callId, name, result, isError);
    } };
    const tool = { name: "effect", label: "effect", description: "test", parameters: Type.Object({}), execute: async () => { executions++; return { content: [], details: {} }; } };
    const outcome = await runToolCall({ type: "toolCall", id: "call", name: "effect", arguments: {} }, {
      tools: [tool], assistantMessage: {} as never, context: { messages: [], tools: [tool], systemPrompt: "" },
      beforeToolCall: async () => blockDispatched(slot, { callId: "call", name: "effect" }, reason),
      afterToolCall: async () => { afterCalls++; return undefined; },
    });
    await store.recordTurnToolEvent("turn", "chat:a", { phase: "end", callId: "call", name: "effect" });
    const running = (await (async () => { const r = new ExecutionStore(file); await r.load(); return r; })()).turn("turn", "chat:a")!.toolEvidence!.calls[0]!;
    assert.deepEqual(running.result, { content: outcome.result, isError: true });
    await store.settleTurn("turn", "chat:a", { consumed: [], outbox: [] });
    const reopened = new ExecutionStore(file); await reopened.load();
    const call = reopened.turn("turn", "chat:a")!.toolEvidence!.calls[0]!;
    assert.equal(executions, 0); assert.equal(afterCalls, 0); assert.equal(outcome.isError, true);
    assert.equal(call.state, "settled");
    // Settlement retires the resolved payload; only its identity stays in the active ledger.
    assert.equal(call.result, undefined);
    assert.deepEqual(reopened.unresolvedOrderActions(order.id), []);
  });
}

test("failed block-result persistence leaves conservative unknown evidence", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "guard-block-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, "ledger.json")); await store.load();
  await store.beginTurn("turn", "chat:a");
  await store.recordTurnToolDispatch("turn", "chat:a", "call", "effect", {});
  assert.deepEqual(await blockDispatched({ active: true, afterToolExecution: async () => { throw Error("disk"); } }, { callId: "call", name: "effect" }, "denied"), { block: true, reason: "denied" });
  await store.settleTurn("turn", "chat:a", { consumed: [], outbox: [] });
  assert.equal(store.turn("turn", "chat:a")!.toolEvidence!.calls[0]!.state, "unknown");
});
