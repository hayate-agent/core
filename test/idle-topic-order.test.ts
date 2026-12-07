import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { semanticTopicLabeler } from "../src/topic-labels.js";
import type { Inbound } from "../src/types.js";
import { FakeRuntime, MemoryChannel, msg, ROOM } from "./fakes.js";

for (const mode of ["same", "new", "ambiguous", "unavailable", "closed", "stopped"] as const) {
  test(`idle topic order: ${mode}`, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "idle-topic-"));
    const store = new ExecutionStore(path.join(home, "executions.json")); await store.load();
    const old = await store.enrollTask("mem:room1", "old", "Investigate issue", "old", "operator");
    if (mode === "closed") {
      const order = store.coreTask(old.id)!;
      await store.decideTask(old, order.revision, "close", "close", "done");
    }
    const backend = { review: async () => {
      if (mode === "unavailable") throw Error("unavailable");
      if (mode === "ambiguous") return JSON.stringify({ ambiguous: true });
      return JSON.stringify(mode === "new" ? { topic: null, inherit: false, tags: ["other"] } : { topic: "old", inherit: true, tags: ["issue"] });
    } };
    const h = new Harness({ runtime: new FakeRuntime(async () => "ok"), executionStore: store,
      taskLifecycle: { enabled: true }, topicLabeler: semanticTopicLabeler(backend as never, () => undefined),
      completionCheck: async () => ({ state: "waiting", reason: "x" }), log: () => {} });
    let deliver!: (input: Inbound) => Promise<void>;
    class Channel extends MemoryChannel {
      readonly operatorSender = "@owner:x";
      override async start(fn: (input: Inbound) => Promise<void>) { deliver = fn; }
    }
    h.addChannel(new Channel()); h.onStateChange = async () => {};
    h.restoreSessions([{ key: "mem:room1", replyTo: ROOM, tasks: [{ id: "old", taskRef: old, original: "Investigate issue", state: mode === "stopped" ? "stopped" : "active", depth: 0,
      recoveryEnrollment: "current", anchor: { id: "old", task: "Investigate issue", receivedAt: 1, outputTags: ["issue"] } }] }]);
    await h.start();
    t.after(async () => { await h.stop(0); await rm(home, { recursive: true, force: true }); });
    await deliver({ ...msg("Status?"), id: "followup" });
    await h.waitForSessionIdle("mem:room1");
    const orders = store.tasks();
    assert.equal(orders.length, mode === "same" ? 1 : 2);
    if (mode === "same") assert.match(JSON.stringify(orders[0]), /Status\?/);
  });
}
