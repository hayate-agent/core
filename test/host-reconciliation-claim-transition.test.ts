import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";

for (const transition of ["yield", "defer", "release"] as const) test(`host reconciliation fences a running sibling's next claim after ${transition}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "host-transition-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const store = new ExecutionStore(file); await store.load();
  const child = await store.submit("room", "sibling", "work", "direct", 1,
    { taskId: "task", original: "work", depth: 0 });
  const claim = await store.claim(child.id);
  await store.beginTurn("host", "room", undefined, "task", true);
  assert.equal(store.list()[0]!.token, claim.token);
  await store.checkpoint(child.id, claim.token!, "retained-checkpoint");
  if (transition === "yield") await store.yieldStep(child.id, claim.token!);
  else if (transition === "release") await store.releaseUnstartedClaim(child.id, claim.token!);
  else {
    await store.intent(child.id, claim.token!, "retained-effect", "unsafe");
    await store.deferAssessment(child.id, claim.token!, Date.now() + 60000);
  }
  await assert.rejects(store.claim(child.id), /Parent is executing/);
  const restored = new ExecutionStore(file); await restored.load();
  await restored.beginTurn("host", "room", undefined, "task", true);
  await assert.rejects(restored.claim(child.id), /Parent is executing/, "fence survives replay");
  await restored.settleTurn("host", "room", { outbox: [], consumed: [] });
  assert.equal(restored.parentTakeoverActive(restored.list()[0]!), false);
  if (transition !== "defer") assert.equal((await restored.claim(child.id)).status, "running");
});
