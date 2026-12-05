import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel } from "./fakes.js";

// Minerva: a worker result event of a task whose other worker is still running was started,
// refused by the ledger takeover claim ("Worker currently executing this task") and retained
// for retry — about 4x/minute for the whole worker runtime. Since #1592 the result is
// reconciled once while the sibling keeps running; it must never churn in the inbox.
test("a worker result event is reconciled once while another worker of the same task runs; no retry churn", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "busy-result-"));
  const store = new ExecutionStore(path.join(dir, "executions.json")); await store.load();
  const logs: string[] = [];
  const runtime = new FakeRuntime(() => "processed result");
  const h = new Harness({ runtime, executionStore: store, tickMs: 60_000, busyMode: "queue", hostEventAllowed: () => true, log: m => logs.push(m) });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  t.after(async () => { await h.stop(0); await rm(dir, { recursive: true, force: true }); });
  const dependency = { taskId: "task", original: "work", depth: 0 };
  h.restoreSessions([{ key: "room", tasks: [{ id: "task", original: "work", state: "active", depth: 0 } as never] }]);
  const done = await store.submit("room", "worker-a", "part a", "direct", 1, dependency);
  const running = await store.submit("room", "worker-b", "part b", "direct", 1, dependency);
  const a = await store.claim(done.id); await store.complete(done.id, a.token!, "result a");
  const b = await store.claim(running.id);
  await h.accept({ id: "result-a", sessionKey: "room", source: "host", hostEvent: { executionId: done.id }, text: "result a", taskId: "task" } as never);
  for (let i = 0; i < 5; i++) { await h.tick(); await new Promise(r => setTimeout(r, 5)); }
  assert.deepEqual(logs.filter(l => /retained in inbox for retry|Worker currently executing/.test(l)), [], logs.join("\n"));
  await h.waitForSessionIdle("room");
  assert.deepEqual(runtime.sessions.get("room")?.prompts, ["result a"], "processed exactly once, not retried");
  assert.equal(h.pendingInputs().length, 0, "nothing left spinning in the inbox");
  assert.equal(store.list().find(e => e.id === running.id)!.token, b.token, "running sibling keeps its own claim");
});
