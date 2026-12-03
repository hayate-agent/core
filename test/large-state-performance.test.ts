import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareSessionState, ShardEncodingCache } from "../src/session-state-storage.js";
import { StateStore, type PersistedState } from "../src/state.js";
import { Harness } from "../src/harness.js";
import { Subagents, type SubagentRecord } from "../src/subagents.js";
import { FakeRuntime } from "./fakes.js";

const big = (i: number) => ({ key: `api:retained:${i}`, tasks: [{ id: `t${i}`, original: `Retained order ${i} ` + "x".repeat(40_000), state: "blocked" as const, depth: 0 }] });
const state = (sessions: PersistedState["sessions"]): PersistedState => ({ version: 1, paused: false, busyMode: "queue", sessions });

test("cached shard encoding is byte-identical to a fresh encoding, also after in-place, reorder and type changes", () => {
  const cache = new ShardEncodingCache();
  const s = state([{ key: "a", hashtags: [{ tag: "x" }] as never, tasks: [{ id: "1", original: "o", state: "active", depth: 0 }] }, { key: "b", goal: { text: "g" } as never }]);
  const check = () => {
    const fresh = prepareSessionState(JSON.parse(JSON.stringify(s))), cached = prepareSessionState(s, () => false, cache);
    assert.deepEqual(cached.manifest, fresh.manifest);
    assert.deepEqual([...cached.shards], [...fresh.shards]);
  };
  check(); check();
  s.sessions[0]!.tasks![0]!.state = "blocked"; check();                       // in-place scalar change
  s.sessions[0]!.tasks!.push({ id: "2", original: "p", state: "active", depth: 1 }); check(); // array growth
  (s.sessions[0] as any).hashtags[0].tag = 1; check();                          // type change
  const { hashtags, ...rest } = s.sessions[0]!; s.sessions[0] = { ...rest, hashtags } as never; check(); // key order
  (s.sessions[1] as any).goal = { text: "g", extra: undefined }; check();       // undefined members are omitted like JSON
  (s.sessions[1] as any).goal = new Date(0); check();                           // toJSON: never cached, still exact
  const tags = [{ tag: "y" }]; (s.sessions[0] as any).hashtags = tags; check();
  (tags as any).toJSON = () => ["replaced"]; check();                          // an array's own toJSON is honoured
  (s.sessions[0] as any).hashtags = [{ tag: "y" }]; check();
  s.sessions.reverse(); check();
  s.sessions.pop(); check();
});

test("Minerva-sized state: re-capturing unchanged conversations does not re-encode or re-hash them", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "large-state-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new StateStore(path.join(dir, "state.json"));
  const s = state(Array.from({ length: 400 }, (_, i) => big(i)));
  await store.capture(() => s);
  let hashed = 0;
  const crypto = await import("node:crypto");
  const update = crypto.Hash.prototype.update;
  crypto.Hash.prototype.update = function (this: any, data: any, ...rest: any[]) { hashed += typeof data === "string" ? data.length : data.length ?? 0; return update.call(this, data, ...rest); } as never;
  try {
    s.sessions[3]!.tasks![0]!.state = "active";
    await store.capture(() => s);
  } finally { crypto.Hash.prototype.update = update; }
  // Only the one changed conversation (~40 kB) is hashed, never the 16 MB of unchanged ones.
  assert.ok(hashed < 200_000, `hashed ${hashed} bytes for one changed conversation`);
  const restored = await new StateStore(path.join(dir, "state.json")).load();
  assert.equal(restored!.sessions[3]!.tasks![0]!.state, "active");
  assert.equal(restored!.sessions.length, 400);
});

const child = (id: string, task: string, state: SubagentRecord["state"]): SubagentRecord => ({ id, parent: "parent", parentTaskId: task,
  sessionKey: `subagent:${id}`, state, expiresAt: 1, parentStopped: true,
  handover: { task: "Original", context: "Retained", constraints: "No replay", expectedResult: "Evidence", acceptance: "Verified", model: "p/m", thinking: "off" } });

test("a restart does not re-cancel children whose earlier cancellation already settled; a live child is still stopped", async () => {
  let saves = 0;
  const h = new Harness({ runtime: new FakeRuntime(), tickMs: 60000 });
  const subagents = new Subagents(h, async () => { saves++; });
  subagents.restore([child("settled-1", "stopped", "cancelled"), child("settled-2", "stopped", "cancelled")]);
  await subagents.cancelStoppedTasks([{ parent: "parent", taskId: "stopped" }]);
  assert.equal(saves, 0, "already settled cancellations cost no host save on restart");
  // A cancelled record whose child conversation still has queued work is stopped again.
  subagents.restore([child("live", "stopped", "cancelled")]);
  h.state("subagent:live").queue.push({ id: "q", sessionKey: "subagent:live", source: "api", text: "still queued" });
  await subagents.cancelStoppedTasks([{ parent: "parent", taskId: "stopped" }]);
  assert.ok(saves > 0, "a child that can still run is revoked again");
  assert.equal(h.state("subagent:live").queue.length, 0);
});
