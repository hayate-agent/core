import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { PartitionedJson } from "../src/partitioned-json.js";
import { heavy } from "./heavy.js";

// Bulk volume (10,000 retained turns, ~2 minutes on a CI runner): heavy class, nightly.
test("unresolved turns survive capacity boundary while new and unrecorded turns remain durable", heavy({ timeout: 600_000 }), async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "unresolved-capacity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "ledger.json");
  const initial = new ExecutionStore(file); await initial.load();
  await initial.beginTurn("seed", "chat");
  await initial.recordTurnToolDispatch("seed", "chat", "call", "write", {});
  await initial.settleTurn("seed", "chat", { consumed: [], outbox: [] });
  await initial.acknowledgeTurn("seed", "chat");
  const storage = new PartitionedJson(file, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 });
  const ledger = (await storage.load())!;
  const seed = (ledger.turns as object[])[0];
  ledger.turns = Array.from({ length: 10000 }, (_, i) => ({ ...seed, id: `retained-${i}` }));
  await storage.save(ledger);
  const store = new ExecutionStore(file); await store.load();
  await store.reconcileSettledTurns(new Set());
  const reopened = new ExecutionStore(file); await reopened.load();
  assert.ok(reopened.turn("retained-0", "chat"));
  assert.ok(reopened.turn("retained-9999", "chat"));
  await reopened.beginTurn("new", "chat");
  await reopened.settleUnrecordedTurn("missing", "chat", { consumed: [], outbox: [] });
  const again = new ExecutionStore(file); await again.load();
  assert.equal(again.turn("new", "chat")?.preEffect, true);
  assert.equal(again.turn("missing", "chat")?.state, "settled");
  assert.notEqual(again.turn("missing", "chat")?.preEffect, true);
  for (const id of ["retained-0", "retained-9999"]) {
    assert.equal(again.turn(id, "chat")?.toolEvidence?.calls[0]?.state, "unknown");
  }
  await assert.rejects(again.beginTurn("retained-0", "other"), /identity conflict/i);
});
