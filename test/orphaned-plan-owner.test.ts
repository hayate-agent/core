import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../src/execution.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime, MemoryChannel } from './fakes.js';

for (const childState of ['completed', 'blocked'] as const) test(`orphaned running plan: spent independent parent step is reassessed, child ${childState}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orphan-owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, 'ledger.json')); await store.load();
  const original = 'Repair delivery behavior and queue safety';
  const child = await store.submit('mem:room1', 'repair', original, 'sequential', 1,
    { taskId: 'parent', original, depth: 0 });
  const claim = await store.claim(child.id);
  if (childState === 'blocked') {
    await store.intent(child.id, claim.token!, 'unresolved-effect', 'unsafe');
    await store.fail(child.id, claim.token!, 'assessment-stalled');
  } else await store.complete(child.id, claim.token!, 'Inspection complete, repair remains');
  let runs = 0, checks = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { runs++; return 'New safe investigation completed'; }),
    executionStore: store, completionCheck: async () => ++checks === 1
      ? { state: 'continue', next: 'Inspect the existing diff without replaying unknown child effects' } : { state: 'blocked' } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  h.restoreSessions([{ key: 'mem:room1', task: { id: 'parent', original, state: 'active', depth: 2,
    recoveryEnrollment: 'current', explicitBlocked: false, recoveryAssessment: 'claimed',
    recoveryRetry: { attempts: 1, nextAt: 1, diagnostic: 'inconclusive' },
    supervisorDecision: { verdict: 'unresolved', dependencyHold: { reason: 'independent-next-proposed',
      evidence: 'old-child-snapshot', parentDepth: 1, next: 'OBSOLETE proposal must not replay' } } } }]);
  t.after(() => h.stop(0));
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.equal(runs, 1, 'fresh independent assessment owns a single real execution, not a forever-running plan label');
  assert.ok(checks >= 1);
  assert.equal(store.list()[0]!.status, childState, 'unknown child effects remain fenced; no replay or resume');
});
