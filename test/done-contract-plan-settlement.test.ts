import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Harness } from '../src/harness.js';
import { ExecutionStore } from '../src/execution.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';
import type { TaskTodo } from '../src/task-lifecycle.js';

for (const mode of ['superseded', 'failed', 'retitled'] as const) test(`DoD follows committed plans, not ${mode} proposals`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dod-plan-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const store = new ExecutionStore(path.join(dir, 'executions.json')); await store.load();
  const ref = await store.enrollTask('mem:room1','original','Repair and verify the defect','operator','operator');
  const initial: TaskTodo = {id:'work',title:'Repair the defect',kind:'work',status:'open',sourceId:'operator'};
  await store.beginTurn('seed','mem:room1');
  await store.settleTurn('seed','mem:room1',{outbox:[],consumed:[],taskOutcome:{ref,expectedRevision:1,eventId:'seed',technical:{state:'open'},plan:[initial]}});
  let originalVersion = '';
  const h = new Harness({runtime:new FakeRuntime(()=>{
    const input = h.state('mem:room1').current!;
    originalVersion = input.doneContract!.version;
    const extra: TaskTodo = {id:'discarded',title:'Discarded proposal',kind:'verification',status:'open',sourceId:'operator'};
    h.proposeTaskPlan('mem:room1',[initial,extra]);
    assert.equal(input.doneContract!.version, originalVersion, 'proposal must not alter acceptance');
    if (mode === 'failed') throw Error('working turn failed after proposal');
    h.proposeTaskPlan('mem:room1', mode === 'retitled'
      ? [{...initial,title:'Defect repaired and verified',status:'done',outcome:'Regression passes'}]
      : [initial,{...extra,id:'committed',title:'Committed verification'}]);
    return 'Retained working result';
  }),executionStore:store,taskLifecycle:{enabled:true},completionCheck:async()=>({state:'blocked'})});
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};t.after(()=>h.stop(0));
  h.restoreSessions([{key:'mem:room1',tasks:[{id:'original',taskRef:ref,original:'Repair and verify the defect',state:'active',depth:0,recoveryEnrollment:'current'}]}]);
  await h.submit({...msg('continue'),id:'original',taskId:'original',taskRef:ref}); await h.drained();
  const contract=h.snapshotSessions()[0].tasks![0].doneContract!;
  assert.ok(!contract.criteria.some(k=>k.id==='todo:discarded'));
  assert.equal(contract.criteria.find(k=>k.id==='todo:work')!.outcome, initial.title, 'settlement summary cannot rewrite the original criterion');
  if(mode==='superseded') assert.ok(contract.criteria.some(k=>k.id==='todo:committed'));
  else assert.equal(contract.version,originalVersion);
  if(mode==='retitled') assert.equal(store.coreTask(ref.id)!.plan![0].status,'done');
  if(mode==='failed') assert.deepEqual(store.coreTask(ref.id)!.plan,[initial]);
});
