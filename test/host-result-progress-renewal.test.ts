import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Harness } from '../src/harness.js';
import { ExecutionStore } from '../src/execution.js';
import { FakeRuntime, MemoryChannel } from './fakes.js';
import { repetitions } from '../src/repetition-budget.js';
import { guardResultOrchestration } from '../src/result-orchestration.js';

for (const mode of ['progress', 'no-progress', 'replayed-progress', 'explicit-block', 'refusal'] as const) test(`settled child progress renewal: ${mode}`, async t => {
  const advanced = mode !== 'no-progress';
  const renew = mode === 'progress';
  const home = await mkdtemp(path.join(os.tmpdir(), 'child-progress-'));
  const store = new ExecutionStore(path.join(home, 'executions.json')); await store.load();
  const child = await store.submit('mem:room1', 'child', 'Design repair', 'direct', 1,
    { taskId: 'original', original: 'Implement repair end to end', depth: 20 });
  const claim = await store.claim(child.id);
  await store.complete(child.id, claim.token!, 'Design verified and retained');
  let turns = 0, checks = 0;
  const runtime = new FakeRuntime((_text, key) => {
    turns++;
    if (turns === 1 && mode !== 'explicit-block' && mode !== 'refusal') {
      for (const [tool, args] of [['read', {path: 'retained-result'}], ['plugin_dispatch', {action: 'status', field: 'result', id: child.id}], ['plugin_subagent', {action: 'result'}]] as const)
        assert.doesNotThrow(() => guardResultOrchestration(h, key, tool, args), 'retained result evidence must be readable before assessment');
      for (const tool of ['bash', 'write', 'edit', 'plugin_dispatch_recovery'])
        assert.throws(() => guardResultOrchestration(h, key, tool), /independent assessment required/, 'read-only reconciliation never grants effects');
      assert.throws(() => guardResultOrchestration(h, key, 'plugin_dispatch', {action: 'submit'}), /independent assessment required/);
      assert.doesNotThrow(() => guardResultOrchestration(h, key, 'plugin_task_continuation', {state: 'continue'}));
      const task = h.state(key).task!;
      task.recoveryAdmission = { id: 'different-parent-turn', depth: task.depth + 1, original: task.original,
        next: 'Independent parent step', repetitionReviewed: true };
      assert.throws(() => guardResultOrchestration(h, key, 'bash', { command: 'borrow pending parent permit' }), /independent assessment required/);
      task.recoveryAdmission = undefined;
    }
    if (turns === 2) {
      assert.ok(repetitions(h.state(key).task!) < 20, 'independent renewal precedes the productive follow-up');
      assert.doesNotThrow(() => guardResultOrchestration(h, key, 'bash', {command: 'authorized missing work'}));
    }
    if (mode === 'explicit-block' || mode === 'refusal') {
      assert.throws(() => h.planContinuation(key, { state: 'continue', next: 'Implement verified design' }));
      h.planContinuation(key, { state: 'blocked', next: 'Existing hold remains' });
    } else h.planContinuation(key, { taskId: 'original', state: turns === 1 ? 'continue' : 'completed', next: 'Implement verified design' });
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
    state: 'blocked', termination: 'productive_budget_exhausted', explicitBlocked: mode === 'explicit-block', depth: 20,
    anchor: { id: 'original', task: 'Implement repair end to end', receivedAt: 1 },
    ...(mode === 'refusal' ? { refusal: { count: 2, explanation: 'Provider refusal' } } : {}),
    repetition: { version: 1, progressPolicy: 2, repetitions: 20, attempts: 20,
      evidence: mode === 'replayed-progress' ? ['assessment:d4d2f3c75ef465745414a7ca084a6adfd63e427a0164096d67f2912bd311f191'] : [] } } }]);
  await h.accept({ id: 'result', executionTurnId: 'result-turn', source: 'host', sessionKey: 'mem:room1',
    text: 'Design verified and retained', hostEvent: { executionId: child.id } });
  await h.drained();
  const task = h.snapshotSessions()[0]!.task!;
  if (mode !== 'explicit-block' && mode !== 'refusal') assert.ok(checks >= 1, 'child result gets independent assessment despite parent stagnation');
  assert.equal(turns, renew ? 2 : 1, 'only a novel independent milestone admits further work');
  assert.equal(repetitions(task), renew ? 1 : mode === 'explicit-block' || mode === 'refusal' ? 20 : 21);
  assert.equal(task.state, renew ? 'completed' : mode === 'no-progress' || mode === 'replayed-progress' ? 'active' : 'blocked');
  if (renew) assert.equal(task.termination, undefined);
  await h.tick(); await h.drained(); assert.equal(turns, renew ? 2 : 1);
});
