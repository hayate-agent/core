import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../src/execution.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime, MemoryChannel } from './fakes.js';

test('Odo: prior reassessments never consume the mandate; invalid waiting retains ownership until a semantic decision', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'odo-wait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExecutionStore(path.join(dir, 'ledger.json')); await store.load();
  const original = 'Deliver a verified dashboard and retain unfinished checks';
  const ref = await store.enrollTask('mem:room1', 'order', original, 'source', 'operator');
  let now = 1000, checks = 0, runs = 0;
  const runtime = new FakeRuntime(() => { runs++; return 'Verified artifact; actual browser access is unavailable and independent routes exhausted'; });
  const options = { runtime, executionStore: store, taskLifecycle: { enabled: true }, now: () => now, tickMs: 60000,
    completionCheck: async () => {
      checks++;
      if (checks < 5) return { state: 'waiting' as const };
      if (checks === 5) return { state: 'continue' as const, next: 'Inspect the existing artifact without publishing it again' };
      return { state: 'blocked' as const };
    } };
  const h = new Harness(options); h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  t.after(() => h.stop(0));
  h.restoreSessions([{ key: 'mem:room1', tasks: [{ id: 'order', taskRef: ref, original, state: 'waiting', depth: 83,
    recoveryEnrollment: 'current', evidenceReconciled: 1, explicitBlocked: false,
    repetition: { version: 1, repetitions: 2, attempts: 84, evidence: [], progressPolicy: 2 },
    supervisorDecision: { proposal: 'waiting', verdict: 'waiting' }, anchor: { id: 'source', task: original, receivedAt: 1 } }] }]);
  await h.recoverTasks(); h.releaseRestored();
  assert.equal(checks, 1); assert.equal(runs, 0);
  for (let i=0;i<3;i++) {
    const task=h.snapshotSessions()[0].tasks![0];
    assert.equal(task.state,'active','an invalid wait is not a semantic block');
    assert.ok(task.recoveryRetry,'read-only decision owner persists');
    const before=checks;await h.tick();await h.drained();assert.equal(checks,before,'backoff avoids tight polling');
    now=task.recoveryRetry!.nextAt+1;await h.tick();await h.drained();
  }
  assert.equal(runs,0,'four malformed waits never grant work or exhaust the mandate');
  const next = new Harness(options); next.addChannel(new MemoryChannel()); next.onStateChange=async()=>{};
  t.after(()=>next.stop(0)); next.restoreSessions(h.snapshotSessions());
  now=next.snapshotSessions()[0].tasks![0].recoveryRetry!.nextAt+1;
  await next.recoverTasks();next.releaseRestored();await next.drained();
  assert.equal(runs,1,'fresh semantic continue remains effective after repeated assessments and restart');
  assert.equal(next.snapshotSessions()[0].tasks![0].state,'blocked','the actual evidenced hold, not a counter, stops work');
  const before=checks;
  for(let i=0;i<3;i++){now+=1_000_000;await next.tick();await next.drained();}
  assert.equal(checks,before,'a real unchanged semantic blocker is not repeatedly nudged');
});
