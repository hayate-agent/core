import test from 'node:test';
import assert from 'node:assert/strict';
import { Harness } from '../src/harness.js';
import { FakeRuntime, MemoryChannel } from './fakes.js';
import { repetitions } from '../src/repetition-budget.js';

for (const advanced of [true, false]) test(`productive wait credits settled semantic progress at charge 20: ${advanced}`, async t => {
  const key = 'mem:room1'; let turns = 0, checks = 0;
  const runtime = new FakeRuntime(async () => {
    turns++;
    if (turns === 1) {
      await h.guardWaitTool(key, 'read', {path: 'retained-worker-result'});
      assert.equal(repetitions(h.state(key).task!), 20, 'charge durable before tool effect');
      h.planContinuation(key, {state: 'blocked', next: 'Independent assessment must decide the verified result'});
      return 'Retained integration result verified; publication is the remaining authorized step';
    }
    assert.ok(advanced);
    assert.equal(h.state(key).task!.repetition!.attempts, 20, 'settlement did not double-charge the productive wait');
    return 'Authorized remaining publication completed';
  });
  const h = new Harness({runtime, now: () => 61000, completionCheck: async () => ++checks === 1
    ? {state: 'continue', next: 'Perform remaining authorized publication', progress: {advanced, fingerprint: 'retained integration independently verified'}}
    : {state: 'completed'}});
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{key, task: {id: 'original', original: 'Repair, verify and publish', state: 'waiting', depth: 37,
    anchor: {id: 'original', task: 'Repair, verify and publish', receivedAt: 1},
    next: 'Inspect existing worker evidence', wait: {reason: 'Existing worker result', nextAt: 61000, deadline: 900000},
    repetition: {version: 1, progressPolicy: 2, repetitions: 19, attempts: 19, evidence: []}}}]);
  await h.tick(); await h.drained();
  const task = h.snapshotSessions()[0].task!;
  assert.equal(turns, advanced ? 2 : 1);
  assert.equal(checks, advanced ? 2 : 1, 'last charged wait still gets independent assessment');
  assert.equal(repetitions(task), advanced ? 1 : 20);
  assert.equal(task.state, advanced ? 'completed' : 'active');
  if (!advanced) { assert.equal(task.termination, undefined); assert.equal(task.recoveryRetry?.diagnostic, 'invalid_response'); }
  await h.tick(); await h.drained(); assert.equal(turns, advanced ? 2 : 1, 'no replay from ticks');
});
