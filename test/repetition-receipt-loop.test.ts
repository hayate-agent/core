import assert from 'node:assert/strict';
import test from 'node:test';
import { accountRepetition, repetitions, type RepetitionBudget } from '../src/repetition-budget.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';

test('changing tool observations never replenish the continuation budget', () => {
 let task: { depth: number; repetition?: RepetitionBudget } = { depth: 0 };
 for (let turn = 0; turn < 20; turn++) {
  accountRepetition(task, 'same-tree', 'same-tree', { receipt: `read-status-with-new-time-${turn}`, advanced: false });
  task = JSON.parse(JSON.stringify(task));
 }
 assert.equal(repetitions(task), 20);
 assert.equal(task.repetition?.attempts, 20);
 assert.ok(task.repetition?.evidence.includes('tool:read-status-with-new-time-19'), 'evidence retained, not permission');
 accountRepetition(task, 'new-tree', 'newer-tree', { receipt: 'another-result' });
 assert.equal(repetitions(task), 0, 'real observed advancement is accounted even beyond the review signal; accounting grants no authority');
});

test('installed legacy receipt-only loop is exhausted immediately after restore', () => {
 const task = { depth: 66, repetition: { version: 1 as const, repetitions: 0, attempts: 67,
  evidence: Array.from({ length: 38 }, (_, i) => `tool:observed-${i}`) } };
 assert.ok(repetitions(JSON.parse(JSON.stringify(task))) >= 20);
});

test('migration charges only receipt-only tail, not prior independently verified work', () => {
 const task = { depth: 70, repetition: { version: 1 as const, repetitions: 0, attempts: 71,
  evidence: ['tool:old-1', 'tool:old-2', 'assessment:verified-milestone', 'tool:new-1', 'tool:new-2'] } };
 assert.equal(repetitions(task), 1, 'first receipt may belong to verified milestone turn');
 accountRepetition(task, 'tree', 'tree', { receipt: 'new-3' });
 assert.equal(repetitions(task), 2); assert.equal(task.repetition.progressPolicy, 2);
 accountRepetition(task, 'tree', 'new-tree', { receipt: 'edit' });
 assert.equal(repetitions(task), 0);
 accountRepetition(task, 'new-tree', 'new-tree', { advanced: true, fingerprint: 'new verified requirement', receipt: 'test' });
 assert.equal(repetitions(task), 0, 'real independent progress still receives credit');
});

test('real main pump stops changing status-read loop instead of burning endless turns', async () => {
 let turns = 0;
 const runtime = new FakeRuntime((_text, key) => {
  turns++;
  runtime.sessions.get(key)!.options.at(-1)!.onEvent?.({ type: 'tool', phase: 'end', name: 'read', detail: `Worker active; updatedAt=${turns}` });
  h.planContinuation(key, { state: 'continue', next: 'Read worker status again' });
  return 'NO_REPLY';
 });
 const h = new Harness({ runtime, progressEvidence: async () => 'unchanged-tree', tickMs: 60000,
  completionCheck: async () => ({ state: 'continue', next: 'Read worker status again', progress: { advanced: false } }) });
 h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
 try {
  await h.submit(msg('Complete the authorized implementation')); await h.drained();
  assert.equal(turns, 20); assert.equal(h.snapshotSessions()[0]!.task?.state, 'active');
  assert.equal(h.state('mem:room1').task?.recoveryRetry?.diagnostic, 'invalid_response');
  assert.equal(h.state('mem:room1').task?.recoveryAdmission, undefined);
  await h.tick(); await h.drained(); assert.equal(turns, 20, 'tick cannot authorize another read loop');
 } finally { await h.stop(0); }
});
