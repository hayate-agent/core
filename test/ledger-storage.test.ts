import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExecutionStore, executionRecoveryHash } from "../src/execution.js";
import { ConnectorLedgerStorage, LEDGER_POINTER_FORMAT, PartitionedLedgerStorage, readLedgerDocument, resolveLedgerStorage, ledgerStorageFactory } from "../src/ledger-storage.js";
import { PartitionedJson } from "../src/partitioned-json.js";
import { defaultConfig } from "../src/config.js";

const arrays = { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 };
const dependency = { taskId: "original", depth: 2, original: "exact authority ".repeat(2000), retainedSnapshot: { stops: ["preserved"] } };
// A durable-enough JSON-file connector: exercises Core's authority protocol without a database.
const CONNECTOR = `
import { readFile, writeFile, unlink } from "node:fs/promises";
export const calls = [];
export function createLedgerBackend(file) {
  const target = file + ".memory.json";
  return {
    async read() { try { return JSON.parse(await readFile(target, "utf8")); } catch (e) { if (e.code === "ENOENT") return undefined; throw e; } },
    async write(snapshot, marker) {
      calls.push(marker);
      if (globalThis.failConnectorWrite) { const e = Error("injected write failure"); e.rolledBack = globalThis.failConnectorWrite === "rolledBack"; throw e; }
      const document = { ...snapshot.header };
      for (const { name, chunk, rows } of snapshot.collections) document[name] = rows.flatMap(row => chunk > 1 ? JSON.parse(row.raw) : [JSON.parse(row.raw)]);
      let previous; try { previous = JSON.parse(await readFile(target, "utf8")); } catch {}
      await writeFile(target, JSON.stringify({ document, marker: marker ?? previous?.marker }), { mode: 0o600 });
    },
    async remove() { await unlink(target).catch(() => {}); },
  };
}`;
async function home(t: import("node:test").TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-storage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "connector.mjs"), CONNECTOR);
  return path.join(dir, "executions.json");
}
const connector = (file: string) => resolveLedgerStorage({ engine: "connector.mjs" }, path.dirname(file));
const store = async (file: string, engine?: "connector") => {
  const storage = engine ? await connector(file) : {};
  const s = new ExecutionStore(file, { reclaimTaskBookPages: true, storage }); await s.load(); return s;
};
const connectorStorage = async (file: string) => (await connector(file)).factory!(file, arrays) as ConnectorLedgerStorage;

test("connector engine: fresh ledger commits through intent → commit → pointer and reloads exactly", async t => {
  const file = await home(t);
  const s = await store(file, "connector");
  const task = await s.submit("parent", "request", "authorized", "direct", 1, dependency);
  await s.control(task.id, "pause");
  const expected = executionRecoveryHash(s.list()[0]!);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { format: LEDGER_POINTER_FORMAT, version: 1, engine: "connector.mjs" });
  // (the test connector reports no location)
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(existsSync(`${file}.engine-intent`), false);
  const cold = await store(file, "connector");
  assert.equal(executionRecoveryHash(cold.list()[0]!), expected);
  assert.deepEqual(cold.events(), s.events());
  assert.equal((await cold.submit("parent", "request", "authorized", "direct", 1, dependency)).id, task.id, "idempotency survives");
  assert.deepEqual(await readLedgerDocument(file, arrays).then(doc => (doc?.executions as unknown[]).length), 1);
});

test("partitioned → connector → partitioned migrates losslessly and reclaims the superseded representation", async t => {
  const file = await home(t);
  const json = await store(file);
  const task = await json.submit("parent", "request", "authorized", "direct", 1, dependency);
  await json.control(task.id, "pause");
  const expected = executionRecoveryHash(json.list()[0]!);
  assert.ok(existsSync(`${file}.parts`));
  const migrated = await store(file, "connector");
  assert.equal(executionRecoveryHash(migrated.list()[0]!), expected);
  await migrated.ack("migration barrier");
  assert.equal(JSON.parse(await readFile(file, "utf8")).format, LEDGER_POINTER_FORMAT);
  assert.equal(existsSync(`${file}.parts`), false, "row files reclaimed after the pointer commit");
  const after = migrated.events();
  const back = await store(file);
  assert.equal(executionRecoveryHash(back.list()[0]!), expected);
  assert.deepEqual(back.events(), after);
  await back.ack("back barrier");
  assert.equal(JSON.parse(await readFile(file, "utf8")).format, "hayate-partitioned-json");
  assert.equal(existsSync(`${file}.memory.json`), false, "superseded connector data removed");
  const again = await store(file);
  assert.deepEqual(again.events(), back.events());
});

test("crash between connector commit and pointer: recovery adopts the commit only for the exact source bytes", async t => {
  const file = await home(t);
  const old = { version: 2, executions: [], events: [{ seq: 1, message: "old" }] };
  await new PartitionedJson(file, arrays).save(old);
  const original = await readFile(file, "utf8");
  const first = await connectorStorage(file);
  assert.deepEqual(await first.load(), old);
  first.publishPointer = async () => { throw Error("crash before pointer"); };
  const doc = { ...old, events: [...old.events, { seq: 2, message: "new" }] };
  await assert.rejects(first.save(doc), /crash before pointer/);
  assert.throws(() => first.assertWritable(), /restart required/, "committed but unpublished: fenced");
  assert.equal(await readFile(file, "utf8"), original);
  assert.deepEqual(await readLedgerDocument(file, arrays), doc);
  assert.deepEqual(await new PartitionedLedgerStorage(file, arrays).load(), doc, "default engine sees the newer generation too");
  const restarted = await connectorStorage(file);
  assert.deepEqual(await restarted.load(), doc);
  assert.equal(JSON.parse(await readFile(file, "utf8")).format, LEDGER_POINTER_FORMAT, "publication finished at load");
  assert.equal(existsSync(`${file}.engine-intent`), false);
});

test("a file generation newer than the intent is never shadowed by connector data", async t => {
  const file = await home(t);
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await new PartitionedJson(file, arrays).save(old);
  const first = await connectorStorage(file);
  await first.load();
  first.publishPointer = async () => { throw Error("crash before pointer"); };
  await assert.rejects(first.save({ ...old, events: [{ seq: 1 }, { seq: 2 }] }), /crash before pointer/);
  const newer = { version: 2, executions: [], events: [] };
  await new PartitionedJson(file, arrays).save(newer); // e.g. written by an older Core
  assert.deepEqual(await (await connectorStorage(file)).load(), newer);
  assert.deepEqual(await new PartitionedLedgerStorage(file, arrays).load(), newer);
});

test("a migration back to JSON retires the connector's recovery path before the switch", async t => {
  const file = await home(t);
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await new PartitionedJson(file, arrays).save(old);
  const originalBytes = await readFile(file, "utf8");
  const first = await connectorStorage(file);
  await first.load();
  first.publishPointer = async () => { throw Error("crash before pointer"); };
  const inConnector = { ...old, events: [{ seq: 1 }, { seq: 2 }] };
  await assert.rejects(first.save(inConnector), /crash before pointer/);
  const back = new PartitionedLedgerStorage(file, arrays);
  assert.deepEqual(await back.load(), inConnector);
  const json = { ...inConnector, events: [...inConnector.events, { seq: 3 }] };
  await back.save(json);
  assert.equal(existsSync(`${file}.engine-intent`), false);
  // Even if a later generation reproduces the original file bytes, old connector data cannot match.
  await writeFile(`${file}.memory.json`, JSON.stringify({ document: inConnector, marker: "stale" }), { mode: 0o600 });
  await writeFile(file, originalBytes, { mode: 0o600 });
  assert.deepEqual(await new PartitionedLedgerStorage(file, arrays).load(), old);
  assert.deepEqual(await (await connectorStorage(file)).load(), old);
});

test("connector → connector: a commit whose pointer was never published wins over the old pointer", async t => {
  const file = await home(t);
  const dir = path.dirname(file);
  await writeFile(path.join(dir, "other.mjs"), CONNECTOR.replaceAll('".memory.json"', '".other.json"'));
  const a = await connectorStorage(file);
  await a.load();
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await a.save(old);
  const b = (await resolveLedgerStorage({ engine: "other.mjs" }, dir)).factory!(file, arrays) as ConnectorLedgerStorage;
  assert.deepEqual(await b.load(), old);
  b.publishPointer = async () => { throw Error("crash before pointer"); };
  const newer = { ...old, events: [{ seq: 1 }, { seq: 2 }] };
  await assert.rejects(b.save(newer), /crash before pointer/);
  assert.equal(JSON.parse(await readFile(file, "utf8")).engine, "connector.mjs", "old pointer still in place");
  assert.deepEqual(await readLedgerDocument(file, arrays), newer);
  assert.deepEqual(await readLedgerDocument(file, arrays), newer);
  const restarted = (await resolveLedgerStorage({ engine: "other.mjs" }, dir)).factory!(file, arrays) as ConnectorLedgerStorage;
  assert.deepEqual(await restarted.load(), newer);
  assert.equal(JSON.parse(await readFile(file, "utf8")).engine, "other.mjs");
});

test("connector B commit unpublished → restart on A: B is published before A migrates, crash in A's migration keeps B", async t => {
  const file = await home(t);
  const dir = path.dirname(file);
  await writeFile(path.join(dir, "other.mjs"), CONNECTOR.replaceAll('".memory.json"', '".other.json"'));
  const a = await connectorStorage(file);
  await a.load();
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await a.save(old);
  const b = (await resolveLedgerStorage({ engine: "other.mjs" }, dir)).factory!(file, arrays) as ConnectorLedgerStorage;
  await b.load();
  b.publishPointer = async () => { throw Error("crash before pointer"); };
  const newer = { ...old, events: [{ seq: 1 }, { seq: 2 }] };
  await assert.rejects(b.save(newer), /crash before pointer/);
  const back = await connectorStorage(file);
  assert.deepEqual(await back.load(), newer);
  assert.equal(JSON.parse(await readFile(file, "utf8")).engine, "other.mjs", "B published before A starts its migration");
  assert.equal(existsSync(`${file}.engine-intent`), false);
  const global = globalThis as { failConnectorWrite?: string };
  global.failConnectorWrite = "uncertain";
  try { await assert.rejects(back.save({ ...newer, events: [...newer.events, { seq: 3 }] }), /injected/); }
  finally { delete global.failConnectorWrite; }
  assert.deepEqual(await readLedgerDocument(file, arrays), newer, "B's generation stays authoritative");
  const again = await connectorStorage(file);
  assert.deepEqual(await again.load(), newer);
  await again.save({ ...newer, events: [...newer.events, { seq: 3 }] });
  assert.equal(JSON.parse(await readFile(file, "utf8")).engine, "connector.mjs");
  assert.equal((await readLedgerDocument(file, arrays))?.events instanceof Array, true);
});

test("migrating back to JSON keeps the connector commit recoverable until the index is published", async t => {
  const file = await home(t);
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await new PartitionedJson(file, arrays).save(old);
  const first = await connectorStorage(file);
  await first.load();
  first.publishPointer = async () => { throw Error("crash before pointer"); };
  const committed = { ...old, events: [{ seq: 1 }, { seq: 2 }] };
  await assert.rejects(first.save(committed), /crash before pointer/);
  const back = new PartitionedLedgerStorage(file, arrays);
  back.reclaim = true;
  assert.deepEqual(await back.load(), committed);
  (back as unknown as { write: unknown }).write = async () => { throw Error("crash during index publication"); };
  await assert.rejects(back.save({ ...committed, events: [...committed.events, { seq: 3 }] }), /crash during index publication/);
  assert.equal(JSON.parse(await readFile(file, "utf8")).format, LEDGER_POINTER_FORMAT, "connector published before the JSON migration");
  assert.deepEqual(await new PartitionedLedgerStorage(file, arrays).load(), committed, "connector commit still authoritative");
});

test("an alias or relocated copy of the same connector storage is never migrated or removed", async t => {
  const file = await home(t);
  const dir = path.dirname(file);
  const first = await store(file, "connector");
  await first.submit("parent", "request", "authorized", "direct", 1, dependency);
  const expected = first.events();
  // Same module under another spelling.
  const alias = await resolveLedgerStorage({ engine: "./connector.mjs" }, dir);
  const viaAlias = new ExecutionStore(file, { reclaimTaskBookPages: true, storage: alias });
  await viaAlias.load();
  await viaAlias.ack("alias");
  assert.ok(existsSync(`${file}.memory.json`));
  assert.equal(JSON.parse(await readFile(file, "utf8")).engine, "./connector.mjs");
  const reopened = await store(file, "connector");
  assert.deepEqual(reopened.events().slice(0, expected.length), expected);
  assert.deepEqual(reopened.events(), viaAlias.events());
  assert.deepEqual(reopened.list().map(e => e.id), first.list().map(e => e.id));
});

test("a relocated copy of a connector module addressing the same storage (location) is never removed", async t => {
  const file = await home(t);
  const dir = path.dirname(file);
  const located = CONNECTOR.replace("return {", "return { location: target,");
  await writeFile(path.join(dir, "v1.mjs"), located);
  await writeFile(path.join(dir, "v2.mjs"), located); // e.g. a new software version directory
  const open = async (engine: string) => { const s = new ExecutionStore(file, { reclaimTaskBookPages: true, storage: await resolveLedgerStorage({ engine }, dir) }); await s.load(); return s; };
  const v1 = await open("v1.mjs");
  await v1.submit("parent", "request", "authorized", "direct", 1, dependency);
  const v2 = await open("v2.mjs");
  await v2.ack("upgrade");
  assert.ok(existsSync(`${file}.memory.json`), "shared storage not removed");
  assert.equal(JSON.parse(await readFile(file, "utf8")).engine, "v2.mjs");
  assert.equal((await open("v2.mjs")).events().length, v2.events().length);
  // The old software directory is gone: the pointer's location still resolves to the new module.
  await writeFile(path.join(dir, "v3.mjs"), located);
  await v2.ack("before removal");
  await rm(path.join(dir, "v2.mjs"));
  const v3 = await open("v3.mjs");
  assert.deepEqual(v3.events(), (await open("v3.mjs")).events());
  assert.equal(JSON.parse(await readFile(file, "utf8")).engine, "v3.mjs");
  assert.ok(existsSync(`${file}.memory.json`));
});

test("ENOENT from a connector behind a pointer is damage, never an empty ledger", async t => {
  const file = await home(t);
  const dir = path.dirname(file);
  await writeFile(path.join(dir, "enoent.mjs"), `
export function createLedgerBackend(file) {
  let stored;
  return {
    async read() { if (globalThis.connectorEnoent) { const e = Error("shard missing"); e.code = "ENOENT"; throw e; } return stored; },
    async write(snapshot, marker) { stored = { document: { ...snapshot.header, ...Object.fromEntries(snapshot.collections.map(c => [c.name, c.rows.map(r => JSON.parse(r.raw))])) }, marker }; },
  };
}`);
  const storage = await resolveLedgerStorage({ engine: "enoent.mjs" }, dir);
  const s = new ExecutionStore(file, { storage }); await s.load();
  await s.submit("parent", "request", "authorized", "direct", 1, dependency);
  const global = globalThis as { connectorEnoent?: boolean };
  global.connectorEnoent = true;
  try { await assert.rejects(new ExecutionStore(file, { storage }).load(), /connector unavailable/); }
  finally { delete global.connectorEnoent; }
});

test("a missing connector module behind a pointer or a matching intent is damage, never an empty ledger", async t => {
  const file = await home(t);
  const dir = path.dirname(file);
  // A pointer naming a module that does not exist (removed with an old software directory).
  const pointer = `${JSON.stringify({ format: LEDGER_POINTER_FORMAT, version: 1, engine: "never-installed.mjs" })}\n`;
  await writeFile(file, pointer, { mode: 0o600 });
  await assert.rejects(new ExecutionStore(file, {}).load(), /connector unavailable/);
  await assert.rejects(new ExecutionStore(file, { storage: await connector(file) }).load(), /connector unavailable/);
  assert.equal(await readFile(file, "utf8"), pointer, "pointer untouched");
  // Matching intent naming a removed module.
  const file2 = path.join(dir, "intent.json");
  await new PartitionedJson(file2, arrays).save({ version: 2, executions: [], events: [] });
  const { createHash } = await import("node:crypto");
  const source = createHash("sha256").update(await readFile(file2, "utf8")).digest("hex");
  await writeFile(`${file2}.engine-intent`, JSON.stringify({ engine: "absent.mjs", source, nonce: "n" }));
  await assert.rejects(new ExecutionStore(file2, {}).load(), /connector unavailable/);
});

test("a committed migration whose connector data vanished fails closed (fresh and existing ledger)", async t => {
  for (const existing of [false, true]) {
    const file = await home(t);
    const old = { version: 2, executions: [], events: [{ seq: 1 }] };
    if (existing) await new PartitionedJson(file, arrays).save(old);
    const first = await connectorStorage(file);
    await first.load();
    first.publishPointer = async () => { throw Error("crash before pointer"); };
    await assert.rejects(first.save({ ...old, events: [{ seq: 1 }, { seq: 2 }] }), /crash before pointer/);
    assert.equal(JSON.parse(await readFile(`${file}.engine-intent`, "utf8")).committed, true);
    await rm(`${file}.memory.json`);
    await assert.rejects((await connectorStorage(file)).load(), /Missing committed ledger document/);
    await assert.rejects(new PartitionedLedgerStorage(file, arrays).load(), /Missing committed ledger document/);
  }
});

test("a crash before the connector commit (intent pending, no data) keeps the previous file authoritative", async t => {
  const file = await home(t);
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await new PartitionedJson(file, arrays).save(old);
  const first = await connectorStorage(file);
  await first.load();
  const global = globalThis as { failConnectorWrite?: string };
  global.failConnectorWrite = "uncertain";
  try { await assert.rejects(first.save({ ...old, events: [] }), /injected/); }
  finally { delete global.failConnectorWrite; }
  assert.equal(JSON.parse(await readFile(`${file}.engine-intent`, "utf8")).committed, undefined);
  assert.deepEqual(await new PartitionedLedgerStorage(file, arrays).load(), old);
});

test("a stale intent left after a published pointer is retired by any writer, even without reclaim", async t => {
  const file = await home(t);
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await new PartitionedJson(file, arrays).save(old);
  const originalBytes = await readFile(file, "utf8");
  const first = await connectorStorage(file);
  await first.load();
  const migrated = { ...old, events: [{ seq: 1 }, { seq: 2 }] };
  // Crash after the pointer, before the intent removal: keep a copy of the intent and restore it.
  const realPublish = first.publishPointer.bind(first);
  let intentCopy = "";
  first.publishPointer = async () => { intentCopy = await readFile(`${file}.engine-intent`, "utf8"); await realPublish(); };
  await first.save(migrated);
  await writeFile(`${file}.engine-intent`, intentCopy, { mode: 0o600 });
  // Default engine without reclaim (like review-executions.json) loads the pointer and migrates back.
  const back = new PartitionedLedgerStorage(file, arrays);
  assert.deepEqual(await back.load(), migrated);
  assert.equal(existsSync(`${file}.engine-intent`), false, "stale intent retired at load");
  await back.save({ ...migrated, events: [{ seq: 1 }, { seq: 2 }, { seq: 3 }] });
  // A later generation reproduces the original bytes: the old connector data must not resurrect.
  await writeFile(file, originalBytes, { mode: 0o600 });
  assert.deepEqual(await new PartitionedLedgerStorage(file, arrays).load(), old);
});

test("ENOENT while finishing a recovery publication is damage, never an empty ledger", async t => {
  const file = await home(t);
  const first = await connectorStorage(file);
  await first.load();
  first.publishPointer = async () => { throw Error("crash before pointer"); };
  const committed = { version: 2, executions: [], events: [{ seq: 1 }] };
  await assert.rejects(first.save(committed), /crash before pointer/); // fresh ledger: no file yet
  const restarted = await connector(file);
  const s = new ExecutionStore(file, { storage: { ...restarted, factory: (f, a) => {
    const storage = restarted.factory!(f, a) as ConnectorLedgerStorage;
    storage.publishPointer = async () => { const e = Error("parent vanished") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e; };
    return storage;
  } } });
  await assert.rejects(s.load(), /storage damaged/);
  assert.deepEqual(await readLedgerDocument(file, arrays), committed, "committed document still recoverable");
});

test("malformed migration intents (pending or committed) fail closed instead of being discarded", async t => {
  const file = await home(t);
  const old = { version: 2, executions: [], events: [{ seq: 1 }] };
  await new PartitionedJson(file, arrays).save(old);
  for (const intent of ['{"engine":"connector.mjs","source":"fresh"}', '{"engine":"connector.mjs","committed":true}', '[]', 'null',
    '{"engine":"connector.mjs","source":"fresh","nonce":"n","committed":false}', '{"engine":"","source":"fresh","nonce":"n"}']) {
    await writeFile(`${file}.engine-intent`, intent, { mode: 0o600 });
    await assert.rejects(new PartitionedLedgerStorage(file, arrays).load(), /Invalid ledger migration intent/, intent);
    await assert.rejects((await connectorStorage(file)).load(), /Invalid ledger migration intent/, intent);
    assert.ok(existsSync(`${file}.engine-intent`), "kept for inspection");
  }
  await writeFile(`${file}.engine-intent`, "{broken", { mode: 0o600 });
  await assert.rejects(new PartitionedLedgerStorage(file, arrays).load(), SyntaxError);
});

test("partition reclaim never follows a symlinked parts directory", async t => {
  const file = await home(t);
  const foreign = await mkdtemp(path.join(os.tmpdir(), "ledger-foreign-"));
  t.after(() => rm(foreign, { recursive: true, force: true }));
  const victim = path.join(foreign, `${"a".repeat(64)}.json`);
  await writeFile(victim, "{}");
  await symlink(foreign, `${file}.parts`);
  const s = await store(file, "connector");
  await s.submit("parent", "request", "authorized", "direct", 1, dependency);
  await s.ack("reclaim");
  assert.ok(existsSync(victim), "foreign file untouched");
});

test("connector write failures: a proven rollback stays writable, anything else fences", async t => {
  const file = await home(t);
  const s = await connectorStorage(file);
  await s.load();
  await s.save({ version: 2, executions: [], events: [] });
  const global = globalThis as { failConnectorWrite?: string };
  try {
    global.failConnectorWrite = "rolledBack";
    await assert.rejects(s.save({ version: 2, executions: [], events: [{ seq: 1 }] }), /injected/);
    s.assertWritable();
    global.failConnectorWrite = "uncertain";
    await assert.rejects(s.save({ version: 2, executions: [], events: [{ seq: 1 }] }), /injected/);
    assert.throws(() => s.assertWritable(), /restart required/);
  } finally { delete global.failConnectorWrite; }
});

test("a pointer naming a connector without committed data refuses to load instead of starting empty", async t => {
  const file = await home(t);
  const s = await store(file, "connector");
  await s.submit("parent", "request", "authorized", "direct", 1, dependency);
  await rm(`${file}.memory.json`);
  await assert.rejects(store(file, "connector"), /Missing committed ledger document/);
  await assert.rejects(store(file), /Missing committed ledger document/);
});

test("connector modules are validated; unknown builtin names are rejected", async t => {
  const file = await home(t);
  const dir = path.dirname(file);
  await writeFile(path.join(dir, "broken.mjs"), "export function createLedgerBackend() { return { read() {} }; }");
  const broken = await resolveLedgerStorage({ engine: "broken.mjs" }, dir);
  assert.throws(() => new ExecutionStore(file, { storage: broken }), /lacks write\(\)/);
  await assert.rejects(resolveLedgerStorage({ engine: "missing.mjs" }, dir));
  assert.deepEqual(await resolveLedgerStorage({ engine: "partitioned-json" }, dir), { engine: "partitioned-json" });
  assert.throws(() => ledgerStorageFactory({ engine: "sqlite" }), /connector/);
});

test("storage.engine configuration is validated", () => {
  assert.equal(defaultConfig({ home: "/tmp/x", storage: { engine: "plugins/ledger-sqlite/index.mjs" } }).storage?.engine, "plugins/ledger-sqlite/index.mjs");
  assert.throws(() => defaultConfig({ home: "/tmp/x", storage: { engine: "" } }), /storage.engine/);
  assert.throws(() => defaultConfig({ home: "/tmp/x", storage: { other: 1 } as never }), /storage.engine/);
});
