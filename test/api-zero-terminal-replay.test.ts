import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RunRegistry } from "../src/api/runs.js";
import { ApiChannel } from "../src/api/server.js";

for (const capacity of [0, 1, 3]) {
  for (const outcome of ["completed", "failed", "cancelled"] as const) {
    test(`terminal replay capacity=${capacity} outcome=${outcome}`, async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "terminal-"));
      try {
        const file = path.join(dir, "runs.json");
        const runs = new RunRegistry(file, { maxEvents: capacity, now: () => 1_800_000_000_000 });
        const r = runs.create({ session_key: "fixture" });
        runs.started(r.run_id);
        await runs.finish(r.run_id, "fixture result", outcome);
        const cursor = r.seq - 2;
        const before = runs.subscribe(r.run_id, cursor, () => {});
        assert.equal(before.closed, true);
        assert.equal(before.replay.length, 1);
        assert.equal(before.replay[0].seq, r.seq - 1);
        assert.equal(before.replay[0].data.event, `run.${outcome}`);
        assert.equal(before.replay[0].data[outcome === "failed" ? "error" : "output"], "fixture result");
        assert.deepEqual(runs.subscribe(r.run_id, r.seq - 1, () => {}).replay, []);
        const restarted = new RunRegistry(file, { maxEvents: capacity, now: () => 1_800_000_000_000 });
        await restarted.load();
        assert.deepEqual(restarted.subscribe(r.run_id, cursor, () => {}).replay, before.replay);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }
}

test("HTTP SSE reconnect receives the zero-capacity terminal result", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "terminal-"));
  const runs = new RunRegistry(path.join(dir, "runs.json"), { maxEvents: 0 });
  const key = ["fixture", "credential"].join("-");
  const api = new ApiChannel({ key, agent: "fixture", host: "127.0.0.1", port: 0, runs, models: async () => [], cancel: async () => false });
  try {
    await api.start(async () => {});
    const r = runs.create({ session_key: "fixture" });
    await runs.finish(r.run_id, "terminal fixture result");
    const response = await fetch(`http://127.0.0.1:${api.address!.port}/v1/runs/${r.run_id}/events`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /"event":"run.completed"/);
    assert.match(text, /"output":"terminal fixture result"/);
  } finally { await api.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("zero capacity preserves active live delivery and terminal closure", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "terminal-"));
  try {
    const runs = new RunRegistry(path.join(dir, "runs.json"), { maxEvents: 0 });
    const r = runs.create({ session_key: "fixture" });
    const events: unknown[] = [];
    const subscription = runs.subscribe(r.run_id, -1, event => events.push(event));
    assert.equal(subscription.closed, false);
    assert.deepEqual(subscription.replay, []);
    runs.started(r.run_id);
    await runs.finish(r.run_id, "done");
    assert.equal(events.at(-1), null);
    assert.ok(events.some(e => e && (e as { data: { event: string } }).data.event === "run.completed"));
    subscription.unsubscribe();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
