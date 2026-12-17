import test from 'node:test';
import { ExecutionStore } from '../src/execution.js';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { assignmentState } from '../src/assignment-state.js';
import type { Execution } from '../src/execution.js';

test('assignment state is scoped to the sole accepted input, bounded and text-free',()=>{
  const parent='plugin:workspaces:alpha', id='a'.repeat(36), input=parent+':'+id;
  const row={parent,status:'paused',question:{text:'private'},dependency:{anchor:{inputIds:[input]}}} as Execution;
  assert.equal(assignmentState(parent,id,[]),undefined);
  assert.equal(assignmentState(parent,id,Array(65).fill(row)),undefined);
  const mixed={...row,dependency:{anchor:{inputIds:[input,'second']}}} as Execution;
  const state=assignmentState(parent,id,[row,mixed,{...row,parent:'foreign'}, {...row,status:'running'}, {...row,status:'blocked',diagnosticCode:'assessment-stalled'}]);
  assert.deepEqual(state,{version:1,counts:{running:0,ready:0,paused:1,blocked:2,completed:0,cancelled:0},questions:1,held:2,assessments:1});
  assert.equal(assignmentState(parent,'b'.repeat(36),[row]),undefined);
  assert.equal(assignmentState(parent,id,[mixed],undefined,2,{state:'interrupted',effects:'clear'}),undefined);
});

test('v2: exact turn receipts outlive ack, never disclose inputs and require actual recovery',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'assignment-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'ledger'), parent='plugin:workspaces:alpha',id='a'.repeat(36);
  let store=new ExecutionStore(file);await store.load();
  const binding={event:155,input:parent+':'+id,task:'task.board.'+'a'.repeat(48)};
  const begin=(turn:string,letter:string)=>store.beginTurn(turn,parent,undefined,undefined,false,undefined,{...binding,input:parent+':'+letter.repeat(36)});
  await begin('a','a');assert.equal(store.directReceipt(parent,id)?.state,'running');
  await store.resolveInterruptedTurn('a',parent,0,{outbox:[],consumed:[]});
  await store.acknowledgeTurn('a',parent);
  await begin('b','b');await store.markTurnEffectsBegun('b',parent);
  await store.settleTurn('b',parent,{direct:{state:'unavailable',model:'private',dispatchFenced:true},outbox:[],consumed:[]});
  await store.acknowledgeTurn('b',parent);
  await begin('c','c');await store.recordTurnToolDispatch('c',parent,'one','write',{});
  await store.resolveInterruptedTurn('c',parent,0,{outbox:[],consumed:[]});
  await begin('d','d');await store.settleTurn('d',parent,{direct:{state:'result',model:'other'},outbox:[],consumed:[]});
  await assert.rejects(store.resolveInterruptedTurn('d',parent,0,{outbox:[],consumed:[]}));
  store=new ExecutionStore(file);await store.load();
  const get=(letter:string)=>store.directReceipt(parent,letter.repeat(36));
  assert.deepEqual(get('a'),{state:'interrupted',effects:'clear'});
  assert.deepEqual(get('b'),{state:'unavailable',effects:'clear'});assert.equal(get('c')?.effects,'unknown');assert.equal(get('d')?.state,'result');
  assert.equal(store.directReceipt(parent+'x',id),undefined);await assert.rejects(begin('other','a'));
  await store.beginTurn('ok',parent); await store.settleTurn('ok',parent,{outbox:[],consumed:[],direct:{state:'result',model:'private'}});
  const state=assignmentState(parent,'b'.repeat(36),[],undefined,2,get('b'));
  assert.deepEqual(state?.version===2 && state.direct,{state:'unavailable',effects:'clear',recovered:true});
});
test('ready is admission, running requires a token, a protected reason survives aggregation',()=>{
  const parent='plugin:workspaces:kg',id='a'.repeat(36);
  const row={parent,status:'ready',dependency:{anchor:{inputIds:[parent+':'+id]}}} as Execution;
  const view=assignmentState(parent,id,[row,{...row,status:'running'}],()=> 'order_unresolved',2);
  assert.equal(view?.counts.ready,0); assert.equal(view?.counts.running,0);
  assert.deepEqual(view?.version===2 && view.reasons,['order_unresolved']);
});

test('answer receipt requires exact authenticated input, generation, stream and committed follow-up state',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'answer-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'ledger'), parent='plugin:workspaces:alpha',id='a'.repeat(36);
  const store=new ExecutionStore(file);await store.load();
  const ref=await store.enrollTask(parent,'job','inspect','start','operator',undefined,true);
  const row=await store.submit(parent,'one','inspect','direct',1,{taskId:'job',original:'inspect',depth:0,taskRef:ref});
  await store.ask(row.id,(await store.claim(row.id)).token!,'Which connector?');
  const question=store.list(parent)[0]!.question!.id;
  const answer=(stream=parent,generation=ref.generation)=>store.answer(stream,row.id,question,'verified',true,undefined,{...ref,generation},parent+':'+id);
  await assert.rejects(answer('foreign'));await assert.rejects(answer(parent,ref.generation+1));
  assert.equal(store.answerReceipt(parent,id),undefined);
  await answer(); await assert.rejects(answer());assert.equal(store.answerReceipt(parent,id),'ready');
  assert.equal(store.answerReceipt('plugin:workspaces:other',id),undefined);
  await store.claim(row.id);const restored=new ExecutionStore(file);await restored.load();
  assert.equal(restored.answerReceipt(parent,id),'running');assert.equal(restored.answerReceipt(parent,'b'.repeat(36)),undefined);
});
