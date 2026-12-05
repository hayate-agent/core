import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Harness } from '../src/harness.js';
import { ExecutionStore } from '../src/execution.js';
import { FakeRuntime, MemoryChannel } from './fakes.js';
import { repetitions } from '../src/repetition-budget.js';

for (const advanced of [true, false]) test(`settled child can renew stagnant parent only with independent novel progress (${advanced})`, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'child-progress-'));
  const store = new ExecutionStore(path.join(home, 'executions.json')); await store.load();
  const child = await store.submit('mem:room1', 'child', 'Design repair', 'direct', 1,
    { taskId: 'original', original: 'Implement repair end to end', depth: 20 });
  const claim = await store.claim(child.id);
  await store.complete(child.id, claim.token!, 'Design verified and retained');
  let turns = 0, checks = 0;
  const runtime = new FakeRuntime((_text, key) => {
    turns++;
    h.planContinuation(key, { state: turns === 1 ? 'continue' : 'completed', next: 'Implement verified design' });
    return turns === 1 ? 'Design received and verified' : 'Repair delivered';
  });
  const h = new Harness({ runtime, executionStore: store,
    hostEventAllowed: input => input.hostEvent?.executionId === child.id,
    completionCheck: async () => ++checks === 1
      ? { state: 'continue', next: 'Implement verified design', progress: { advanced, fingerprint: 'verified design outcome' } }
      : { state: 'completed' } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  t.after(async () => { await h.stop(0); await rm(home, { recursive: true, force: true }); });
  h.restoreSessions([{ key: 'mem:room1', task: { id: 'original', original: 'Implement repair end to end',
    state: 'blocked', termination: 'productive_budget_exhausted', explicitBlocked: false, depth: 20,
    repetition: { version: 1, progressPolicy: 2, repetitions: 20, attempts: 20, evidence: [] } } }]);
  await h.accept({ id: 'result', executionTurnId: 'result-turn', source: 'host', sessionKey: 'mem:room1',
    text: 'Design verified and retained', hostEvent: { executionId: child.id } });
  await h.drained();
  const task = h.snapshotSessions()[0]!.task!;
  assert.ok(checks >= 1, 'child result gets independent assessment despite parent stagnation');
  assert.equal(turns, advanced ? 2 : 1, 'only a novel independent milestone admits further work');
  assert.equal(repetitions(task), advanced ? 1 : 20);
  assert.equal(task.state, advanced ? 'completed' : 'blocked');
  if (advanced) assert.equal(task.termination, undefined);
  await h.tick(); await h.drained(); assert.equal(turns, advanced ? 2 : 1);
});
