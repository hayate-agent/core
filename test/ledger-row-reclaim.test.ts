import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ExecutionStore } from "../src/execution.js";

async function home(t: test.TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-reclaim-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "executions.json");
}
const payloads = async (file: string) => (await readdir(`${file}.parts`)).filter(n => n.endsWith(".json"));
const referenced = async (file: string) => {
  const index = JSON.parse(await readFile(file, "utf8"));
  return new Set(Object.values(index.collections as Record<string, Array<{ hash: string }>>).flat().map(ref => `${ref.hash}.json`));
};

async function toolTurn(store: ExecutionStore, calls: number) {
  const id = crypto.randomUUID(), key = "matrix:room";
  await store.beginTurn(id, key);
  for (let i = 0; i < calls; i++) {
    await store.recordTurnToolDispatch(id, key, `c${i}`, "read", { path: `/x/${i}` });
    await store.recordTurnToolResult(id, key, `c${i}`, "read", { content: [{ type: "text", text: `result ${i}` }] }, false);
  }
  return id;
}

test("the home owner keeps only committed row payloads: tool calls do not grow the directory", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file, { reclaimTaskBookPages: true }); await store.load();
  await toolTurn(store, 25);
  const names = await payloads(file), live = await referenced(file);
  assert.deepEqual(new Set(names), live, "every remaining payload is referenced by the committed index");
  const reloaded = new ExecutionStore(file); await reloaded.load();
  assert.equal(reloaded.snapshot().turns?.[0]?.toolEvidence?.calls.length, 25, "committed evidence intact after pruning");
});

test("startup sweeps orphans of earlier writers and crashed stages, never referenced payloads", async t => {
  const file = await home(t);
  const writer = new ExecutionStore(file); await writer.load();
  await toolTurn(writer, 10);
  await writeFile(path.join(`${file}.parts`, `${"a".repeat(64)}.json`), "{}", { mode: 0o600 });
  await writeFile(path.join(`${file}.parts`, `${"b".repeat(64)}.json.123.x.tmp`), "{}", { mode: 0o600 });
  const before = await payloads(file);
  assert.ok(before.length > (await referenced(file)).size, "a non-owner writer leaves superseded generations");
  const owner = new ExecutionStore(file, { reclaimTaskBookPages: true }); await owner.load();
  assert.deepEqual(new Set(await readdir(`${file}.parts`)), await referenced(file));
  assert.equal(owner.snapshot().turns?.[0]?.toolEvidence?.calls.length, 10);
  const cold = new ExecutionStore(file); await cold.load();
  assert.equal(cold.snapshot().turns?.[0]?.toolEvidence?.calls.length, 10);
});

test("a store that does not own the home never deletes row payloads", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file); await store.load();
  await toolTurn(store, 5);
  assert.ok((await payloads(file)).length > (await referenced(file)).size);
});

test("a deleted unchanged row is repaired at the next barrier even with cached encodings", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file, { reclaimTaskBookPages: true }); await store.load();
  const turn = await toolTurn(store, 3);
  for (const name of await payloads(file)) await rm(path.join(`${file}.parts`, name));
  await store.ack("repair");
  const cold = new ExecutionStore(file); await cold.load();
  assert.equal(cold.turn(turn, "matrix:room")?.toolEvidence?.calls.length, 3);
});

test("an own __proto__ key in retained tool input survives later commits and reload", async t => {
  const file = await home(t);
  const store = new ExecutionStore(file, { reclaimTaskBookPages: true }); await store.load();
  const id = crypto.randomUUID(), key = "matrix:room";
  await store.beginTurn(id, key);
  const input = JSON.parse('{"__proto__":{"polluted":true},"path":"/x"}');
  await store.recordTurnToolDispatch(id, key, "c0", "write", input);
  await store.ack("later commit 1"); await store.ack("later commit 2");
  const cold = new ExecutionStore(file); await cold.load();
  const kept = cold.turn(id, key)!.toolEvidence!.calls[0]!.input as Record<string, unknown>;
  assert.ok(Object.hasOwn(kept, "__proto__"), "own key retained");
  assert.deepEqual(JSON.parse(JSON.stringify(kept)), JSON.parse('{"__proto__":{"polluted":true},"path":"/x"}'));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
