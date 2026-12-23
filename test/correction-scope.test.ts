import {test} from 'node:test';
import assert from 'node:assert/strict';
import {correctionScope, PLAN_ONLY} from '../src/correction-scope.js';
import {Harness} from '../src/harness.js';
import {FakeRuntime} from './fakes.js';

test('current offline step beats a conflicting correction even on false positive or absent model', async()=>{
  const step='Helm prüfen; kein Live-Deploy in diesem Schritt';
  const note='Commit and push, trigger only the ArgoCD/GitOps sync';
  const signal=new AbortController().signal;
  for(const judge of [undefined,async()=> 'aligned',async()=> 'conflict',async()=>{throw Error('offline')}])
    assert.equal(await correctionScope(step,'',note,signal,judge),PLAN_ONLY);
  assert.equal(await correctionScope('Review','','Change files',signal,async()=> 'conflict'),PLAN_ONLY);
  assert.equal(await correctionScope('Review','','Change files',signal,async()=> 'unknown'),PLAN_ONLY);
  assert.equal(await correctionScope(step,'','Inspect the lint output',signal,async()=> 'aligned'),'Inspect the lint output');
});
test('unconfirmed corrections fail closed for non-deployment restrictions and later steps', async()=>{
  const signal=new AbortController().signal;
  const cases=[
    ['Inspect the repository without modifying files','','Edit the configuration'],
    ['Review the change; implementation is a later step','','Implement the change now'],
    ['Inspect the repository','Do not access customer data','Read customer records'],
    ['Review','','Inspect the lint output'],
  ];
  for(const [step,steering,hint] of cases) {
    assert.equal(await correctionScope(step,steering,hint,signal),PLAN_ONLY);
    assert.equal(await correctionScope(step,steering,hint,signal,async()=>{throw Error('unavailable')}),PLAN_ONLY);
  }
  assert.equal(await correctionScope('Review','','Inspect the lint output',signal,async()=> 'aligned'),'Inspect the lint output');
});
test('settled correction retains bounded tool evidence without prior prompts or whole checkpoint',async()=>{
  const h=new Harness({runtime:new FakeRuntime(),tickMs:60000});let seed='';
  const source='dispatch:job:old',target='dispatch:job:new';
  const previous=await h.sessionFor(source),next=await h.sessionFor(target);
  Object.assign(previous,{archiveEntries:()=>[{role:'user',text:'OLD PROMPT',id:'p'},...Array.from({length:32},(_,i)=>({id:String(i),role:'toolResult',text:'receipt '+i+' '+ 'x'.repeat(3000)}))]});
  Object.assign(next,{seedHandover:async(s:string)=>{seed=s}});
  try {await h.reconcileSession(source,target,{executionId:'job',intentKey:'step:job:2:medium',settledCorrection:true,checkpoint:JSON.stringify({assessment:{session:source,reply:'latest report'},old:'STALE CHECKPOINT'})});
    assert.ok(Buffer.byteLength(seed)<5000);assert.match(seed,/receipt 31/);assert.match(seed,/latest report/);assert.doesNotMatch(seed,/OLD PROMPT|STALE CHECKPOINT/);
  }finally{await h.stop(0)}
});
