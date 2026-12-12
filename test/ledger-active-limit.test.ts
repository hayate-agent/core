import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";

async function home(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "ledger.json");
}

test("settled turn keeps unresolved call evidence but retires resolved payloads", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "chat:a");
  await store.markTurnEffectsBegun("turn", "chat:a");
  await store.recordTurnToolDispatch("turn", "chat:a", "done", "read", { path: "x".repeat(5000) });
  await store.recordTurnToolResult("turn", "chat:a", "done", "read", { content: "y".repeat(5000) }, false);
  await store.recordTurnToolDispatch("turn", "chat:a", "open", "bash", { command: "deploy" });
  // Running turn: full evidence remains available for transcript recovery.
  assert.ok(store.turn("turn", "chat:a")!.toolEvidence!.calls[0]!.result);
  await store.settleTurn("turn", "chat:a", { consumed: [], outbox: [] });
  const reopened = new ExecutionStore(file); await reopened.load();
  const calls = reopened.turn("turn", "chat:a")!.toolEvidence!.calls;
  assert.deepEqual(calls[0], { id: "done", name: "read", state: "settled" });
  assert.deepEqual(calls[1], { id: "open", name: "bash", state: "unknown", input: { command: "deploy" } });
  assert.ok(reopened.activeBytes() < 3000 || reopened.activeBytes() === 0);
});

test("legacy settled turns are slimmed on restart reconciliation", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file); await store.load();
  await store.beginTurn("turn", "chat:a");
  await store.recordTurnToolDispatch("turn", "chat:a", "done", "read", { big: "x".repeat(5000) });
  await store.recordTurnToolResult("turn", "chat:a", "done", "read", { content: [] }, false);
  await store.recordTurnToolDispatch("turn", "chat:a", "open", "bash", { a: 1 });
  await store.settleTurn("turn", "chat:a", { consumed: [], outbox: [] });
  // Reproduce a ledger written by an older version: settled turn with resolved payloads.
  const legacy = (store as unknown as { data: { turns: Array<{ toolEvidence: { calls: Array<Record<string, unknown>> } }> } }).data.turns[0]!.toolEvidence.calls[0]!;
  legacy.input = { big: "x".repeat(5000) }; legacy.result = { content: [], isError: false };
  await store.submit("p", "persist-legacy", "work", "direct"); // unrelated commit writes the legacy row as is
  const restarted = new ExecutionStore(file); await restarted.load();
  assert.deepEqual(restarted.turn("turn", "chat:a")!.toolEvidence!.calls[0]!.input, { big: "x".repeat(5000) }, "legacy payload on disk");
  await restarted.reconcileSettledTurns(new Set());
  const calls = restarted.turn("turn", "chat:a")!.toolEvidence!.calls;
  assert.equal(calls[0]!.input, undefined);
  assert.deepEqual(calls[1]!.input, { a: 1 });
});

test("exceeding the active limit archives reconciled terminal records immediately and warns", async t => {
  const file = await home(t);
  const logs: string[] = [];
  const store = new ExecutionStore(file, { activeLimitBytes: 20_000, log: message => logs.push(message) }); await store.load();
  const ids: string[] = [];
  for (let i = 0; i < 8; i++) {
    const task = await store.submit("parent", `r${i}`, `work ${i}`, "direct");
    const claimed = await store.claim(task.id);
    await store.complete(task.id, claimed.token!, "e".repeat(4000));
    ids.push(task.id);
  }
  for (const event of store.events()) await store.ack(event.id);
  const open = await store.submit("parent", "open", "still running", "direct");
  // Wait for the post-commit limit archive (bounded).
  // Bounded wait for the post-commit archive pass (independent of machine load).
  for (let i = 0; i < 1000 && (store.activeBytes() > 20_000 || !logs.length); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(store.activeBytes() <= 20_000, String(store.activeBytes()));
  assert.ok(store.list().some(task => task.id === open.id), "unfinished work is never archived");
  const archived = (await readdir(`${file}.archive`)).length;
  assert.ok(archived >= 1 && archived + store.list().length === 9);
  assert.ok(logs.some(line => /exceeded limit .* archived [1-9] terminal records/.test(line)), logs.join("\n"));
  // Request deduplication still holds after the forced archive.
  for (const [i, id] of ids.entries()) assert.equal((await store.submit("parent", `r${i}`, `work ${i}`, "direct")).id, id);
});

test("limit 0 disables forced archiving", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file, { activeLimitBytes: 0 }); await store.load();
  const task = await store.submit("parent", "r", "work", "direct");
  const claimed = await store.claim(task.id); await store.complete(task.id, claimed.token!, "e".repeat(4000));
  for (const event of store.events()) await store.ack(event.id);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(store.list().length, 1);
});

test("size pressure keeps a reopenable contradictory completion active", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file, { activeLimitBytes: 1000, log: () => {} }); await store.load();
  const task = await store.submit("parent", "r", "work", "direct");
  const claimed = await store.claim(task.id); await store.complete(task.id, claimed.token!, "done");
  const row = (store as unknown as { data: { executions: Array<Record<string, unknown>> } }).data.executions[0]!;
  Object.assign(row, { strategy: "sequential", recoverySession: "dispatch:x:y",
    checkpoint: JSON.stringify({ plan: ["a"], outcomes: [{ result: "report\nSTEP-STATUS: blocked: missing access", requested: { model: "m" } }] }) });
  for (const event of store.events()) await store.ack(event.id);
  await store.submit("parent", "other", "more", "direct");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(store.list().some(item => item.id === task.id), "reopen path stays within the regular retention window");
});

test("deferred limit stays inactive until armed (host inputs restored)", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file, { activeLimitBytes: 1000, deferActiveLimit: true, log: () => {} }); await store.load();
  const task = await store.submit("parent", "r", "work", "direct");
  const claimed = await store.claim(task.id); await store.complete(task.id, claimed.token!, "e".repeat(2000));
  for (const event of store.events()) await store.ack(event.id);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(store.list().length, 1);
  store.armActiveLimit();
  for (let i = 0; i < 500 && store.list().length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.list().length, 0);
});
