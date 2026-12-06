import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { orderViews } from "../src/order-views.js";
import { FakeRuntime } from "./fakes.js";
import type { Inbound } from "../src/types.js";

test("order views show only bound unresolved calls across retained turns and restart", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "order-actions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  const a = await store.enrollTask("chat", "a", "A", "a", "operator");
  const b = await store.enrollTask("chat", "b", "B", "b", "operator");
  for (const id of ["older", "newer", "other", "live"]) await store.beginTurn(id, "chat");
  await store.recordTurnToolDispatch("older", "chat", "one", "write", { password: "SECRET-ARG" });
  await store.recordTurnToolDispatch("older", "chat", "done", "read", {});
  await store.recordTurnToolResult("older", "chat", "done", "read", "SECRET-RESULT", false);
  await store.recordTurnToolEvent("newer", "chat", { phase: "end", callId: "two", name: "send" });
  await store.recordTurnToolDispatch("other", "chat", "three", "private", {});
  await store.recordTurnToolDispatch("live", "chat", "four", "live-tool", {});
  await store.settleTurn("older", "chat", { consumed: [], outbox: [] });
  const reopened = new ExecutionStore(file); await reopened.load();
  const harness = new Harness({ runtime: new FakeRuntime(), executionStore: reopened, tickMs: 60000 });
  const inputs = [
    { sessionKey: "chat", executionTurnId: "older", taskRef: a },
    { sessionKey: "chat", executionTurnId: "newer", taskId: "a" },
    { sessionKey: "chat", executionTurnId: "other", taskRef: b },
  ] as Inbound[];
  harness.pendingInputs = () => inputs;
  harness.state("chat").current = { sessionKey: "chat", executionTurnId: "live", taskRef: a } as Inbound;
  const views = orderViews(reopened, () => undefined, id => harness.orderUnresolvedActions(id));
  const orders = views.list("chat");
  assert.deepEqual(orders.find(x => x.id === a.id)?.unresolvedActions, [
    { turnId: "older", id: "one", name: "write", state: "unknown" },
    { turnId: "newer", id: "two", name: "send", state: "unknown" },
    { turnId: "live", id: "four", name: "live-tool", state: "pending" },
  ]);
  assert.deepEqual(orders.find(x => x.id === b.id)?.unresolvedActions, [{ turnId: "other", id: "three", name: "private", state: "pending" }]);
  assert.deepEqual(views.list("elsewhere"), []);
  assert.doesNotMatch(JSON.stringify(orders), /SECRET-ARG|SECRET-RESULT/);
});
