import assert from "node:assert/strict";
import { test } from "node:test";
import { heavy } from "./heavy.js";
import { mkdtemp, readdir, rm, stat, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore, ExecutionClaimConflict } from "../src/execution.js";

async function store(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tb-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const s = new ExecutionStore(path.join(dir, "executions.json")); await s.load();
  return { dir, s };
}

test("task-book staging encodes only changed items: unchanged large books are not re-stringified", heavy(), async t => {
  const { dir, s } = await store(t);
  for (let i = 0; i < 300; i++) await s.enrollTask(`api:x:${i}`, `t${i}`, `order ${i} ` + "x".repeat(2000), `src${i}`, "operator");
  const original = JSON.stringify; let encoded = 0;
  JSON.stringify = function (value: unknown, ...rest: unknown[]) {
    if (value && typeof value === "object" && "original" in (value as object) && "receipts" in (value as object)) encoded++;
    return (original as Function).call(JSON, value, ...rest);
  } as typeof JSON.stringify;
  try {
    // An unrelated ledger write (a turn) stages the task book again.
    await s.beginTurn("turn-1", "main");
    assert.equal(encoded, 0, "no unchanged order is re-encoded");
    const one = s.tasks()[5]!;
    await s.decideTask({ id: one.id, generation: one.generation }, one.revision, "close-5", "close", "done");
    assert.ok(encoded >= 1 && encoded <= 2, `only the changed order is re-encoded (${encoded})`);
  } finally { JSON.stringify = original; }
  // Restart: the committed bytes are exactly what a fresh encode produces.
  const again = new ExecutionStore(path.join(dir, "executions.json")); await again.load();
  assert.deepEqual(again.tasks(), s.tasks());
  assert.equal(again.coreTask(s.tasks()[5]!.id)!.operatorStatus, "done");
});

test("steering clarification is durable, idempotent and keeps its reserved ingress sequence", async t => {
  const { dir, s } = await store(t);
  const ref = await s.enrollTask("mem:room", "task", "Original", "original", "operator");
  const reserved = s.reserveSourceSeq();
  await s.enrollTask("mem:room", "later", "Later", "later", "operator");
  await s.clarifyTaskFromSteering(ref, "steer-1", "More context", reserved);
  await s.clarifyTaskFromSteering(ref, "steer-1", "More context", reserved);
  await assert.rejects(s.clarifyTaskFromSteering(ref, "steer-1", "Conflicting context", reserved), /conflict/i);
  const restarted = new ExecutionStore(path.join(dir, "executions.json")); await restarted.load();
  const order = restarted.coreTask(ref.id)!;
  assert.equal(order.sources.filter(source => source.id === "steer-1").length, 1);
  assert.equal(order.sources.find(source => source.id === "steer-1")!.seq, reserved);
  assert.equal(restarted.tasks().length, 2);
  await restarted.clarifyTaskFromSteering(ref, "steer-1", "More context", reserved);
  assert.equal(restarted.coreTask(ref.id)!.sources.length, 2);
  const current = restarted.coreTask(ref.id)!;
  await restarted.decideTask(ref, current.revision, "close", "close", "done");
  await assert.rejects(restarted.clarifyTaskFromSteering(ref, "steer-2", "Late context"), /reopen/i);
  assert.equal(restarted.coreTask(ref.id)!.operatorStatus, "done");
});

test("a proven-unchanged page whose file was tampered with is re-verified, never trusted", async t => {
  const { dir, s } = await store(t);
  for (let i = 0; i < 70; i++) await s.enrollTask(`api:x:${i}`, `t${i}`, `order ${i}`, `src${i}`, "operator");
  const pageDir = path.join(dir, "executions.json.task-book");
  const before = new Set(await readdir(pageDir));
  // Replace one page's file identity (same bytes, new inode): the cached identity no longer matches.
  const victim = [...before].find(name => name.endsWith(".json"))!;
  const file = path.join(pageDir, victim);
  const raw = await (await import("node:fs/promises")).readFile(file, "utf8");
  await rm(file); await writeFile(file, raw, { mode: 0o600 }); await chmod(file, 0o600);
  await s.beginTurn("turn-2", "main");
  const again = new ExecutionStore(path.join(dir, "executions.json")); await again.load();
  assert.equal(again.tasks().length, 70);
  assert.ok((await stat(file)).isFile());
});

test("a retained input whose worker still runs is refused without copying or rewriting the ledger", async t => {
  const { dir, s } = await store(t);
  const child = await s.submit("main", "worker", "work", "direct", 1, { taskId: "task-a", original: "work", depth: 0 });
  await s.claim(child.id);
  const file = path.join(dir, "executions.json"), mtime = (await stat(file)).mtimeMs;
  const clone = globalThis.structuredClone; let clones = 0;
  globalThis.structuredClone = ((v: unknown, o?: unknown) => { clones++; return (clone as Function)(v, o); }) as typeof structuredClone;
  try {
    await assert.rejects(s.beginTurn("retry-1", "main", undefined, "task-a"), (e: unknown) => e instanceof ExecutionClaimConflict);
  } finally { globalThis.structuredClone = clone; }
  assert.equal(clones, 0, "refusal decided before the ledger copy");
  assert.equal((await stat(file)).mtimeMs, mtime);
});
