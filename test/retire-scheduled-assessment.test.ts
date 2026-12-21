import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Dispatcher } from '../src/dispatcher.js';
import { createDoneContract } from '../src/done-contract.js';
import { ExecutionStore } from '../src/execution.js';
import { executionControlRequest } from '../src/execution-control.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime } from './fakes.js';

for (const mode of ['stalled', 'blocked', 'unknown', 'manual', 'unfinished'] as const) test(`loop assessment retirement: ${mode}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'retire-assessment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'executions.json');
  const store = new ExecutionStore(file); await store.load();
  const parent = 'matrix:loop', occurrence = 'old', source = 'loop:source', original = 'Inspect the queue';
  const ref = await store.enrollTask(parent, occurrence, original, 'schedule', 'schedule');
  const h = new Harness({ runtime: new FakeRuntime(), executionStore: store });
  h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const s = h.state(parent);
  s.loop = { sourceId: 'source', everyMs: 14400000, prompt: original, paused: false, nextAt: Date.now() + 100000 };
  s.tasks = [{ id: occurrence, original, taskRef: ref, state: 'completed', recurringSource: source, depth: 0,
    recoveryEnrollment: 'current', supervisorDecision: { verdict: 'completed' } }];
  const { id } = await store.submit(parent, 'review', original, 'sequential', 1, { taskRef: ref, taskId: occurrence, depth: 0, original });
  const token = (await store.claim(id)).token!, route = { model: 'reviewer' }, key = `step:${id}:0:medium`;
  await store.intent(id, token, key, 'unsafe', route);
  const reply = 'Retained readbacks', contract = createDoneContract(original, `dispatch:${id}:step:0`);
  const report = createHash('sha256').update(JSON.stringify([reply, []])).digest('hex');
  const checkpoint = JSON.stringify({ v: 1, plan: [{ task: original, reason: 'review', role: 'medium', evidence: 'readbacks' }],
    outcomes: [], contracts: { 0: contract }, assessment: { index: 0, reply, tools: 0, evidence: [], attempts: 1,
      receipt: { report, criteria: contract.version, attempts: 1, invalid: 0, result: mode === 'blocked' ? 'blocked' : 'continue' },
      session: `dispatch:${id}:${token}`, outcomeDigest: report, route, effectsUnknown: mode === 'unknown' } });
  if (mode === 'blocked') {
    await store.settleIntent(id, token, key, reply, checkpoint);
    await store.fail(id, token, 'assessment-blocked', { strategy: { version: 1, replaySafe: false }, assessmentHold: { state: 'blocked', step: 0 } });
  } else {
    await store.checkpoint(id, token, checkpoint);
    await store.fail(id, token, 'assessment-stalled');
    if (mode === 'manual') await store.control(id, 'pause');
  }
  await store.beginTurn('result', parent);
  await store.settleTurn('result', parent, { consumed: [], outbox: [], taskOutcome: { ref, expectedRevision: 1, eventId: 'result',
    technical: { state: mode === 'unfinished' ? 'open' : 'completed' } } });
  await store.acknowledgeTurn('result', parent);
  for (const event of store.events()) await store.ack(event.id);
  const request = { op: 'retire-scheduled-assessment', parent, occurrence, id, source, expectedRevision: 0,
    orderRevision: store.coreTask(ref.id)!.revision, checkpointHash: createHash('sha256').update(checkpoint).digest('hex'),
    requestId: 'receipt', text: 'Owner verified all historical readbacks; no uncertain effects remain.' };
  const send = (change = {}) => executionControlRequest({ store } as Dispatcher, { ...request, ...change }, undefined, undefined, undefined, undefined,
    { runtime: () => undefined, control: async () => '', completedOccurrence: h.completedLoopOccurrence.bind(h) });
  const before = store.list();
  assert.equal(h.recurringWorkHeld(parent, source), true);
  for (const change of [{ source: 'loop:other' }, { occurrence: 'other' }, { expectedRevision: 1 }, { orderRevision: 0 }, { checkpointHash: '0'.repeat(64) }])
    await assert.rejects(send(change));
  h.opts.pendingNativeSubagent = () => true;
  await assert.rejects(send()); h.opts.pendingNativeSubagent = () => false;
  assert.deepEqual(store.list(), before);
  if (mode !== 'stalled' && mode !== 'blocked') {
    await assert.rejects(send()); assert.deepEqual(store.list(), before); return;
  }
  await send(); assert.equal(h.recurringWorkHeld(parent, source), false);
  assert.equal((await send() as { replayed: boolean }).replayed, true);
  await assert.rejects(send({ text: 'Different evidence' }));
  const reload = new ExecutionStore(file); await reload.load();
  const retired = reload.list()[0]!;
  assert.equal(retired.status, 'cancelled'); assert.equal(retired.checkpoint, checkpoint);
  assert.deepEqual(retired.retiredAssessment?.intent, before[0]!.intent);
  assert.equal(retired.intent, undefined); assert.equal(reload.events().length, 0);
  assert.deepEqual(reload.coreTask(ref.id), store.coreTask(ref.id));
  const runtime = new FakeRuntime(() => 'Next occurrence');
  const restarted = new Harness({ runtime, executionStore: reload, completionCheck: async () => ({ state: 'completed' }) });
  restarted.onStateChange = async () => {}; t.after(() => restarted.stop(0));
  restarted.restoreSessions(JSON.parse(JSON.stringify(h.snapshotSessions())));
  restarted.state(parent).loop!.nextAt = 0;
  await restarted.tick(); await restarted.waitForSessionIdle(parent); await restarted.tick();
  assert.equal(runtime.sessions.get(parent)?.prompts.length, 1);
  assert.equal(reload.list()[0]!.status, 'cancelled');
});
