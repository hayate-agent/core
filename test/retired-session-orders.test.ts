import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { defaultConfig } from "../src/config.js";
import { FakeRuntime } from "./fakes.js";

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "retired-orders-"));
  const store = new ExecutionStore(path.join(dir, "executions.json"));
  await store.load();
  const enroll = (key: string, text: string) => store.enrollTask(key, `t:${text}`, text, `src:${text}`, "operator");
  return { dir, store, enroll };
}

test("Jobs cutover durably fences legacy chat orders without finishing them or interrupting jobs and schedules", async t => {
  const { dir, store, enroll } = await setup();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const chat = await enroll("workspace:chat", "unverified historical work");
  const job = await store.enrollTask("workspace:chat", "t:job", "actual background work", "src:job", "operator", undefined, true);
  const cron = await store.enrollTask("workspace:chat", "t:cron", "scheduled work", "src:cron", "schedule");
  const original = store.coreTask(chat.id)!;
  assert.deepEqual(await store.archiveChatOrders(), [chat.id]);
  const reload = new ExecutionStore(path.join(dir, "executions.json"));
  await reload.load();
  assert.equal(reload.taskIsOpen(chat), false);
  assert.equal(reload.taskIsOpen(job), true);
  assert.equal(reload.taskIsOpen(cron), true);
  const archived = reload.coreTask(chat.id)!;
  assert.equal(archived.operatorStatus, "unresolved");
  assert.deepEqual(archived.technical, original.technical);
  assert.deepEqual(archived.sources, original.sources);
  assert.match(archived.receipts.at(-1)!.reason!, /without completing or replaying/);
  assert.deepEqual(await reload.archiveChatOrders(), []);
  const harness = new Harness({ runtime: new FakeRuntime(() => ""), executionStore: reload,
    taskLifecycle: { enabled: true, explicitChatJobs: true } });
  await assert.rejects(harness.operatorTaskDecision(chat.id, "reopen", "operator:1", "reopen", "workspace:chat"), /read-only/);
});

test("orders bound only to a retired conversation scope close with an operator receipt; evidence stays and reopen works", async t => {
  const { dir, store, enroll } = await setup();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gone = await enroll("api:paperclip:issue-1", "paperclip order");
  const gone2 = await enroll("api:paperclip", "paperclip root order");
  const live = await enroll("matrix:!room", "live order");
  const similar = await enroll("api:paperclipx:1", "similar prefix order");
  const shared = await enroll("api:paperclip:issue-2", "shared order");
  await store.bindTask("matrix:!room", "t:shared-live", shared);

  assert.deepEqual((await store.retireTasks(["api:paperclip"])).sort(), [gone.id, gone2.id].sort());
  for (const ref of [gone, gone2]) {
    const order = store.coreTask(ref.id)!;
    assert.equal(order.operatorStatus, "done");
    assert.equal(store.taskIsOpen(ref), false);
    const last = order.receipts.at(-1)!;
    assert.equal(last.kind, "operator-close");
    assert.equal(last.sourceId, "operator-config:taskLifecycle.retiredSessions");
    assert.match(last.reason!, /api:paperclip/);
    assert.ok(order.sources.length && order.original, "order evidence preserved");
  }
  for (const ref of [live, similar, shared]) assert.equal(store.taskIsOpen(ref), true, "orders with a live binding or a different scope stay open");

  // Idempotent and cheap: a proven no-op does not rewrite the ledger.
  const before = (await stat(path.join(dir, "executions.json"))).mtimeMs;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await store.retireTasks(["api:paperclip"]), []);
  assert.equal((await stat(path.join(dir, "executions.json"))).mtimeMs, before);

  // An operator reopen is a new generation that the same configuration closes again only as a new, distinct receipt.
  const order = store.coreTask(gone.id)!;
  const reopened = await store.decideTask(gone, order.revision, "reopen-1", "reopen", "Still needed");
  assert.equal(store.taskIsOpen(reopened), true);
  assert.deepEqual(await store.retireTasks(["api:paperclip"]), [gone.id]);
  assert.equal(new Set(store.coreTask(gone.id)!.receipts.map(r => r.id)).size, store.coreTask(gone.id)!.receipts.length);

  // Survives restart.
  const again = new ExecutionStore(path.join(dir, "executions.json")); await again.load();
  assert.equal(again.coreTask(gone2.id)!.operatorStatus, "done");
  assert.equal(again.coreTask(live.id)!.operatorStatus, "open");
});

test("the harness tick applies taskLifecycle.retiredSessions; no scopes means nothing is closed", async t => {
  const { dir, store, enroll } = await setup();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gone = await enroll("api:paperclip:issue-1", "paperclip order");
  const plain = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true } });
  plain.onStateChange = async () => {};
  await plain.tick(); await plain.stop(0);
  assert.equal(store.taskIsOpen(gone), true, "without configuration nothing is inferred");
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store, taskLifecycle: { enabled: true, retiredSessions: ["api:paperclip"] } });
  h.onStateChange = async () => {};
  await h.tick(); await h.stop(0);
  assert.equal(store.taskIsOpen(gone), false);
});

test("retiredSessions configuration accepts exact channel:name scopes only", () => {
  assert.deepEqual(defaultConfig({ home: "/tmp/x", taskLifecycle: { retiredSessions: ["api:paperclip"] } }).taskLifecycle?.retiredSessions, ["api:paperclip"]);
  for (const bad of [["api"], ["*"], ["api:"], [":x"], ["api: x"], "api:paperclip", [1]])
    assert.throws(() => defaultConfig({ home: "/tmp/x", taskLifecycle: { retiredSessions: bad as any } }), /retiredSessions/);
});
