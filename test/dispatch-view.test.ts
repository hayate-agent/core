import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ExecutionStore, type Execution } from '../src/execution.js';
import { dispatchView } from '../src/dispatch-view.js';

test('held assessment uses committed slot and stable ID despite a stale preflight diagnostic',()=>{
 const row={input:'Monitoring ausrollen',strategy:'sequential',status:'paused',diagnosticCode:'assessment-blocked',assessmentHold:{step:0,state:'blocked'},checkpoint:JSON.stringify({v:1,stepIds:[0,2,1],plan:[{},{},{task:'Nach dem Deployment durch Kitsoft prüfen'}],outcomes:[{},{}],assessment:{index:2}})} as Execution;
 assert.deepEqual(dispatchView(row,[row],()=>true,0),{phase:'blocked',automaticResume:false,assessmentStep:3,assessmentStepId:1,acceptedSteps:[0,2],holdCause:'ownership'});
});
test('a planner claim is not a running worker and a preflight failure has no assessed step',()=>{
  const row={strategy:'sequential',status:'running',token:'claim'} as Execution;
  assert.equal(dispatchView(row,[row],()=>true,0)?.phase,'checking');
  delete row.token;row.status='paused';row.diagnosticCode='assessment-blocked';row.assessmentHold={state:'blocked',step:0};
  assert.deepEqual(dispatchView(row,[row],()=>true,0),{phase:'blocked',automaticResume:false});
});
test('a parent status check cannot mask a persistent hold or turn a paused execution into a queue', () => {
  const row = {status:'paused',assessmentHold:{state:'blocked',step:0},diagnosticCode:'assessment-blocked'} as Execution;
  const show=()=>dispatchView(row,[row],()=>true,0,'parent_active');
  assert.deepEqual(show(),{phase:'blocked',automaticResume:false,assessmentStep:1});
  row.status='blocked';row.intent={key:'step',replay:'unsafe'} as Execution['intent'];
  assert.equal(show()?.reason,'effects_unknown');
  row.status='ready';assert.equal(show()?.reason,'parent_active');
  row.status='running';row.token='owned';assert.equal(dispatchView(row,[row],()=>true,0,'claimed')?.phase,'executing');
});

test('A → B → join, independent C survives a stalled review and inbox restart', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'graph-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.json');
  let store = new ExecutionStore(file);
  await store.load();
  const root = await store.submit('room', 'req', 'inspect', 'sequential', 1, {
    taskId: 'turn:abcd',
    original: 'inspect',
    depth: 0,
  });
  const { token } = await store.claim(root.id);
  await store.splitGraph(
    root.id,
    token!,
    {
      v: 1,
      planner: { requested: {} },
      plan: ['a', 'b', 'c'].map((task) => ({ task, role: 'simple', reason: 'inspect', evidence: 'report' })),
      outcomes: [],
    },
    [[], [0], []],
  );
  const [, a, b, c] = store.list();
  const run = await store.claim(a.id);
  await store.intent(a.id, run.token!, 'effect', 'unsafe');
  const proof = JSON.stringify({ outcomes: [], assessment: { index: 0, reply: 'private report' } });
  await store.checkpoint(a.id, run.token!, proof);
  assert.deepEqual(store.dispatchViews('room', [a.id])[a.id], { phase: 'checking' });
  await store.fail(a.id, run.token!, 'assessment-stalled');
  const cToken = (await store.claim(c.id)).token!;
  const checkpoint = JSON.parse(c.checkpoint!);
  checkpoint.outcomes = [{ role: 'simple', result: 'independently verified' }];
  await store.checkpoint(c.id, cToken, JSON.stringify(checkpoint));
  await store.complete(c.id, cToken, 'C verified');
  const notices = () => store.events().filter((e) => e.type === 'assessment-stalled');
  assert.equal(notices().length, 1);
  const id = notices()[0].id;
  for (const ack of [false, true]) {
    if (ack) await store.ack(id);
    store = new ExecutionStore(file);
    await store.load();
    await store.recover(new Map());
    assert.deepEqual(
      notices().map((e) => e.id),
      ack ? [] : [id],
    );
    const views = store.dispatchViews('room', [root.id, a.id, b.id, c.id]);
    assert.deepEqual(views[b.id], { phase: 'held', causeStep: 1 });
    assert.deepEqual(views[root.id], views[b.id]);
    assert.equal(views[c.id].phase, 'verified');
    assert.equal(JSON.stringify(views).includes('private'), false);
    assert.equal(store.list()[1].checkpoint, proof);
    await assert.rejects(store.claim(b.id));
  }
});
test('plan projection requires matching original input and turn, never exposes raw checkpoint data', () => {
  const hash = (value:string) => createHash('sha256').update(value).digest('hex');
  const taskId = 'turn:' + hash(JSON.stringify(['room','source']));
  const row = { id:'root', parent:'room', status:'running', token:'claim', strategy:'sequential',
    requestId:'plan:' + hash('source'), plannedRoute:{}, checkpoint:'{broken',
    dependency:{taskId, anchor:{inputIds:['source']}} } as Execution;
  const show = () => dispatchView(row,[row],()=>true,0)?.planAssignment;
  assert.deepEqual(show(),{scope:'submitted-plan'});
  row.checkpoint = JSON.stringify({v:1,plan:[{task:'private'}],outcomes:[],assessment:{index:0,reply:'private'}});
  assert.deepEqual(show(),{scope:'submitted-plan',windowSteps:1,settledSlots:0});
  row.parent = 'other';
  assert.equal(show(),undefined);
  row.parent = 'room';
  row.dependency!.anchor!.inputIds = ['other'];
  assert.equal(show(),undefined);
  row.dependency!.anchor!.inputIds = ['source'];
  row.requestId = 'plan:' + hash('other');
  assert.equal(show(),undefined);
});

test('a delivered result alone cannot certify missing steps or a swarm with gaps', () => {
  const row = { status: 'completed', strategy: 'sequential', result: 'claimed success' } as Execution;
  const show = () => dispatchView(row, [row], () => true, 0);
  assert.equal(show(), undefined);
  row.checkpoint = JSON.stringify({ v: 1, plan: [{}], outcomes: [] });
  assert.equal(show(), undefined);
  row.checkpoint = JSON.stringify({ v: 1, swarm: { members: [{ id: 'm1' }], results: { m1: { verdict: 'gap' } } } });
  assert.deepEqual(show(), { phase: 'unresolved' });
});
test('a retained assessment stall does not hide current work or the next check after a decision', () => {
  const row = { id: 'a', parent: 'p', strategy: 'sequential', status: 'blocked',
    diagnosticCode: 'assessment-stalled', lastWorkerReportAt: 10 } as Execution;
  const show = () => dispatchView(row, [row], () => true, 20);
  assert.equal(show()?.phase, 'held');
  row.status = 'ready';
  row.assessmentRetryAt = 50;
  assert.deepEqual(show(), { phase: 'retry', nextAt: 50, lastWorkerReportAt: 10 });
  delete row.assessmentRetryAt;
  row.status = 'running';
  assert.equal(show()?.phase, 'unresolved');
  row.token = 'current';
  assert.equal(show()?.phase, 'executing');
  row.checkpoint = JSON.stringify({ outcomes: [], assessment: { index: 0, reply: 'report' } });
  assert.equal(show()?.phase, 'checking');
  assert.equal(dispatchView(row, [row], () => true, 20, 'binding_revoked')?.phase, 'held');
  assert.equal(row.diagnosticCode, 'assessment-stalled');
});

test('scope, generation, missing and cyclic graph edges fail closed', () => {
  const row = (id: string, index: number, waitingOn?: string) =>
    ({
      parent: 'p',
      id,
      status: 'blocked',
      diagnosticCode: 'assessment-stalled',
      dependency: { taskId: 't', taskRef: { id: 't', generation: 1 } },
      graph: { group: 'g', size: 3, index, after: [waitingOn], waitingOn },
    }) as Execution;
  const [a, b, c] = [row('a', 0), row('b', 1, 'a'), row('c', 2, 'b')];
  const show = () => dispatchView(c, [a, b, c], () => true, 0);
  assert.deepEqual(show(), { phase: 'held', causeStep: 1 });
  a.dependency!.taskRef!.generation++;
  assert.equal(show()?.phase, 'unresolved');
  a.dependency!.taskRef!.generation--;
  a.parent = 'x';
  assert.equal(show()?.phase, 'unresolved');
  a.parent = 'p';
  a.graph!.waitingOn = 'c';
  a.graph!.after = ['c'];
  assert.equal(show()?.phase, 'unresolved');
  assert.equal(dispatchView(c, [c], () => true, 0)?.phase, 'unresolved');
  assert.equal(dispatchView(c, [a, b, c], () => false, 0)?.phase, 'stopped');
  c.dependency!.expiresAt = 5;
  assert.equal(dispatchView(c, [a, b, c], () => true, 6)?.phase, 'expired');
});
