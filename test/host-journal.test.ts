import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { defaultConfig } from "../src/config.js";
import { ExecutionStore, executionRecoveryHash } from "../src/execution.js";
import { ConnectorLedgerStorage, resolveLedgerStorage, type LedgerSnapshot } from "../src/ledger-storage.js";
import { StateStore, type PersistedState } from "../src/state.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

const engine = process.env.TEST_JOURNAL_ENGINE || path.resolve("test/journal-connector.mjs");
const chat = { id: "turn", sessionKey: "mem:room1" };
const initial = (): PersistedState => ({ version: 1, paused: false, busyMode: "queue", sessions: [{ key: "other" }],
  pending: [msg("hello")], seen: ["id"], outbox: [], subagents: [] });
const started = (): PersistedState => ({ ...initial(), pending: [{ ...msg("hello"), started: true, executionTurnId: chat.id }] });
async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "journal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "executions.json"), stateFile = path.join(dir, "state.json");
  const storage = await resolveLedgerStorage({ engine }, dir);
  async function open() {
    const store = new ExecutionStore(file, { storage, journalStateFile: stateFile });
    await store.load();
    const connector = store["storage"] as ConnectorLedgerStorage;
    return { store, connector, backend: connector["backend"], state: store.takeJournalState() };
  }
  return { file, stateFile, storage, open };
}

test("journal requires an explicit connector", () => {
  for (const storage of [{ hostJournal: true }, { engine: "partitioned-json", hostJournal: true }, { engine, hostJournal: 1 }])
    assert.throws(() => defaultConfig({ home: "/tmp/x", storage: storage as never }), /hostJournal/);
  assert.equal(defaultConfig({ home: "/tmp/x", storage: { engine, hostJournal: true } }).storage?.hostJournal, true);
});

for (const source of ["partitioned", "connector"]) test(`journal migrates ${source} and sharded host state without changing authority`, async t => {
  const { open, stateFile, file, storage } = await fixture(t);
  const legacy = new ExecutionStore(file, source === "connector" ? { storage } : {});
  await legacy.load();
  await legacy.submit("parent", "request", "work", "direct", 1, { taskId: "id", depth: 1, original: "x".repeat(8000) });
  await legacy.enrollTask("parent", "id", "x".repeat(8000), "src", "operator");
  const row = legacy.list()[0]!;
  const host = new StateStore(stateFile);
  await host.save(initial());
  const manifest = await readFile(stateFile, "utf8");
  const { store, state } = await open();
  assert.deepEqual(state, initial());
  const high = store.reserveSourceSeq();
  await store.captureHost(started, chat);
  assert.equal(await readFile(`${stateFile}.pre-journal`, "utf8"), manifest);
  await assert.rejects(new StateStore(stateFile).load(), /unsupported state version/);
  await assert.rejects(new ExecutionStore(file, { storage }).load());
  const cold = await open();
  assert.deepEqual(cold.state, started());
  assert.equal(cold.store.turn(chat.id, chat.sessionKey)?.preEffect, true);
  assert.equal(cold.store.snapshot().taskBook?.sourceSeq, high);
  assert.deepEqual(cold.store.tasks(), legacy.tasks());
  assert.equal(executionRecoveryHash(cold.store.list()[0]!), executionRecoveryHash(row));
  // Simulate process death after connector commit but before the state pointer rename.
  await writeFile(stateFile, manifest);
  const recovered = await open();
  assert.deepEqual(recovered.state, started());
  await recovered.store.captureHost(started);
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).version, 3);
  await writeFile(stateFile, JSON.stringify(initial()));
  await assert.rejects(open(), /authority/);
});

test("journal admits inbox, sequence and turn in one commit; tool-only transactions reuse unrelated sections", async t => {
  const { open } = await fixture(t);
  const { store, backend } = await open();
  await store.enrollTask("parent", "id", "work", "src", "operator");
  await store.captureHost(initial);
  const writes = t.mock.method(backend, "write");
  const seq = store.reserveSourceSeq();
  await store.captureHost(started, chat);
  await store.captureHost(started);
  assert.equal(writes.mock.callCount(), 1);
  const admission = writes.mock.calls[0]!.arguments[0] as LedgerSnapshot;
  assert.equal(admission.header.sourceSeq, seq);
  const rows = (doc: LedgerSnapshot, name: string) => doc.collections.find(c => c.name === name)!.rows;
  assert.equal(JSON.parse(rows(admission, "turns")[0]!.raw).preEffect, true);
  assert.equal(JSON.parse(rows(admission, "pending")[0]!.raw).executionTurnId, chat.id);
  await store.markTurnEffectsBegun(chat.id, chat.sessionKey);
  await store.recordTurnToolDispatch(chat.id, chat.sessionKey, "call", "read", { path: "test" });
  const effect = writes.mock.calls.at(-1)!.arguments[0] as LedgerSnapshot;
  for (const key of ["tasks", "bindings", "sessions", "pending", "executions"]) assert.equal(rows(effect, key), rows(admission, key));
  const cold = await open();
  await cold.store.reconcileSettledTurns(new Set([chat.id]));
  assert.equal(cold.store.turn(chat.id, chat.sessionKey)?.toolEvidence?.calls[0]!.state, "unknown");
  assert.deepEqual(cold.state, started());
});

test("journal rollback advances neither side; a failed joint admission never reaches a hook or model", async t => {
  const { open } = await fixture(t);
  const { store, backend } = await open();
  await store.captureHost(initial);
  const runtime = new FakeRuntime();
  let hooks = 0;
  const host = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true }, beforeTurn: async () => { hooks++; } });
  host.addChannel(new MemoryChannel());
  const live = () => ({ ...initial(), pending: host.pendingInputs() });
  host.onStateChange = () => store.captureHost(live);
  host.onChatAdmission = admission => store.captureHost(live, admission);
  const session = host.state(chat.sessionKey);
  session.queue.push({ ...msg("hello"), id: "id" });
  const fault = t.mock.method(backend, "write", async () => { throw Object.assign(Error("disk fault"), { rolledBack: true }); }, { times: 1 });
  await host["pump"](session);
  assert.equal(fault.mock.callCount(), 1);
  assert.equal(runtime.opened.length, 0); assert.equal(hooks, 0);
  assert.equal(host.pendingInputs().length, 1);
  assert.equal(store.snapshot().turns, undefined);
  const cold = await open();
  assert.deepEqual(cold.state, initial()); assert.equal(cold.store.snapshot().turns, undefined);
  await store.captureHost(started, chat);
  assert.deepEqual((await open()).state, started());
  await host.stop(0);
});

test("lost commit confirmation fences both writers; cold open sees both or neither", async t => {
  const { open } = await fixture(t);
  const { store, backend } = await open();
  await store.captureHost(initial);
  const write = backend.write.bind(backend);
  t.mock.method(backend, "write", async (...args: Parameters<typeof write>) => { await write(...args); throw Error("lost confirmation"); });
  await assert.rejects(store.captureHost(started, chat), /lost confirmation/);
  await assert.rejects(store.captureHost(initial), /restart required/);
  await assert.rejects(store.beginTurn("second", "other"), /restart required/);
  const cold = await open();
  assert.deepEqual(cold.state, started()); assert.equal(cold.store.turn(chat.id, chat.sessionKey)?.preEffect, true);
});

test("earlier checkpoint and concurrent chat never publish a started input without its matching row", async t => {
  const { open } = await fixture(t);
  const { store, backend } = await open();
  const next = { id: "second", sessionKey: "mem:two" };
  const state = started();
  state.pending!.push({ ...msg("second", "owner", next.sessionKey), started: true, executionTurnId: next.id });
  const writes = t.mock.method(backend, "write");
  await Promise.all([store.captureHost(() => state), store.captureHost(() => state, chat), store.captureHost(() => state, next)]);
  assert.equal(writes.mock.callCount(), 3);
  for (const [index, call] of writes.mock.calls.entries()) {
    const snapshot = call.arguments[0] as LedgerSnapshot;
    const rows = (name: string) => snapshot.collections.find(c => c.name === name)?.rows.map(row => JSON.parse(row.raw)) ?? [];
    const turns = rows("turns").map(row => row.id);
    assert.equal(turns.length, index);
    assert.deepEqual(rows("pending").filter(row => row.started).map(row => row.executionTurnId), turns);
  }
  assert.deepEqual((await open()).state, state);
});

test("queued unrelated checkpoint cannot leak an admission that rolled back", async t => {
  const { open } = await fixture(t);
  const { store, backend } = await open();
  await store.captureHost(initial);
  const live = started();
  t.mock.method(backend, "write", async () => { throw Object.assign(Error("rollback"), { rolledBack: true }); }, { times: 1 });
  await Promise.all([assert.rejects(store.captureHost(() => live, chat), /rollback/),
    store.captureHost(() => ({ ...live, paused: true }))]);
  const cold = await open();
  assert.deepEqual(cold.state, { ...initial(), paused: true });
  assert.equal(cold.store.turn(chat.id, chat.sessionKey), undefined);
});

test("journal reopens after interrupted migration and refuses a missing pointer after the next commit", async t => {
  const { open, stateFile } = await fixture(t);
  const { store, connector } = await open();
  t.mock.method(connector, "publishPointer", async () => { throw Error("interrupted migration"); });
  await assert.rejects(store.captureHost(started, chat), /interrupted migration/);
  await assert.rejects(store.captureHost(initial), /restart required/);
  const cold = await open();
  assert.deepEqual(cold.state, started());
  await cold.store.markTurnEffectsBegun(chat.id, chat.sessionKey);
  await cold.store.recordTurnToolDispatch(chat.id, chat.sessionKey, "call", "read", {});
  await rm(stateFile);
  await assert.rejects(open(), /authority/);
});

test("plain settlement rollback retains pending evidence; an acknowledgement never removes uncertain effects", async t => {
  const { open } = await fixture(t);
  const { store, backend } = await open();
  await store.captureHost(started, chat);
  await store.recordTurnToolDispatch(chat.id, chat.sessionKey, "call", "read", {});
  const settle = () => store.settleTurn(chat.id, chat.sessionKey, { consumed: [], outbox: [] });
  t.mock.method(backend, "write", async () => { throw Object.assign(Error("disk fault"), { rolledBack: true }); }, { times: 1 });
  await assert.rejects(settle(), /disk fault/);
  assert.equal(store.turn(chat.id, chat.sessionKey)?.toolEvidence?.calls[0]?.state, "pending");
  await settle();
  await store.captureHost(() => ({ ...initial(), pending: [] }));
  await store.acknowledgeTurn(chat.id, chat.sessionKey);
  const cold = await open();
  assert.equal(cold.store.turn(chat.id, chat.sessionKey)?.toolEvidence?.calls[0]?.state, "unknown");
  assert.deepEqual(cold.state?.pending, []);
});

test("overlapping checkpoints, turn evidence and task writes serialize; maintenance is not part of publication", async t => {
  const { open } = await fixture(t);
  const { store, backend } = await open();
  const compact = t.mock.method(backend, "compact");
  const host = started();
  await Promise.all([store.captureHost(() => host, chat), store.markTurnEffectsBegun(chat.id, chat.sessionKey),
    store.enrollTask("parent", "id", "work", "src", "operator"), store.captureHost(() => ({ ...host, paused: true }))]);
  host.pending![0]!.text = "must not leak";
  await store.recordTurnToolDispatch(chat.id, chat.sessionKey, "call", "read", {});
  assert.equal(compact.mock.callCount(), 0);
  await store.maintainJournal();
  assert.equal(compact.mock.callCount(), 1);
  const cold = await open();
  assert.deepEqual(cold.state, { ...started(), paused: true });
  assert.equal(cold.store.tasks()[0]!.original, "work");
  assert.equal(cold.store.turn(chat.id, chat.sessionKey)?.toolEvidence?.calls[0]?.state, "pending");
});
