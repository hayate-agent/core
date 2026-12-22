import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkerSupervision,decideProgress,type ProgressReceipt} from '../src/worker-supervision.js';
import {dispatcherConfig} from '../src/dispatcher-config.js';
import {plannedRoute,validateRouting,type RoutingPolicy} from '../src/work-routing.js';

const policy={calls:12,seconds:180,similar:6,timeoutMs:12000};
const answers=(a:string,b:string,c:string,confidence=0.98)=>({outcome_v1:{choice:a,confidence},approach_v1:{choice:b,confidence},capability_v1:{choice:c,confidence}});
const signal=new AbortController().signal;
function call(m:WorkerSupervision,i:number,name='bash') {
  m.observe({type:'tool',phase:'start',name,callId:String(i),detail:`docker run --rm image${i} cat private-file`});
  m.observe({type:'tool',phase:'end',name,callId:String(i),evidence:'sensitive payload'});
}
test('successful varying inspections trigger a single check at safe boundaries; no tool data leaks',async()=>{
 const log:ProgressReceipt[]=[];let requests=0,plans=0;
 const m=new WorkerSupervision({policy,confidence:.85,async assess(state){requests++;assert.doesNotMatch(state,/private-file|sensitive payload/);return answers('no','no','yes')}},'step','implement','test',undefined,false,async r=>{log.push(r)},Date.now,async()=>{plans++;return 'handoff'});
 for(let i=0;i<5;i++)call(m,i);assert.equal(await m.boundary(signal),undefined);assert.equal(requests,0);
 call(m,5);m.observe({type:'tool',name:'read',phase:'start',callId:'pending'});assert.equal(await m.boundary(signal),undefined);
 m.observe({type:'tool',name:'read',phase:'end',callId:'pending'});assert.match((await m.boundary(signal))!,/smallest authorized/);
 for(let i=0;i<6;i++)call(m,i);assert.match((await m.boundary(signal))!,/Reassess/);
 assert.equal(log[0]?.trigger,'similar');assert.equal(log[0]?.repeatedResults,5);assert.equal(log[1]?.planner,'handoff');assert.equal(requests,2);assert.equal(plans,1);
 assert.equal(await m.boundary(signal),undefined);
});
test('elapsed, count, recovery and compaction are evidence checks, never deadlines',async()=>{
 let now=0;const receipts:ProgressReceipt[]=[];
 const m=new WorkerSupervision({policy,confidence:.85,async assess(){return answers('yes','yes','yes')}},'step','diagnose','prove',undefined,true,async r=>{receipts.push(r)},()=>now);
 await m.boundary(signal);now=200000;await m.boundary(signal);call(m,0);assert.equal(await m.boundary(signal),undefined);
 for(let i=0;i<12;i++)call(m,i,i%2?'read':'edit');await m.boundary(signal);
 m.observe({type:'compaction',state:'completed',reason:'threshold'});await m.boundary(signal);
 assert.deepEqual(receipts.map(r=>r.trigger),['recovery','elapsed','calls','compaction']);assert.equal(receipts[2]?.writes,6);
});
test('no speculation from errors, inconclusive assessments, cancellation or secret-shaped input',async()=>{
 assert.equal(decideProgress(undefined,.85,0),'uncertain');assert.equal(decideProgress(answers('no','no','no',.6),.85,3),'uncertain');assert.equal(decideProgress(answers('no','yes','yes'),.85,0),'investigate');
 const m=new WorkerSupervision({policy,confidence:.85,async assess(){throw Error('offline')}},'step','goal','test',undefined,false,async r=>{assert.equal(r.decision,'uncertain')});
 for(let i=0;i<6;i++)call(m,i);assert.equal(await m.boundary(AbortSignal.abort()),undefined);assert.equal(await m.boundary(signal),undefined);
 const secret=new WorkerSupervision({policy,confidence:.85,async assess(){assert.fail('unexpected request')}},'step','password=secret','test',undefined,false,async r=>{assert.equal(r.decision,'uncertain')});
 for(let i=0;i<6;i++)call(secret,i);await secret.boundary(signal);
});
test('opt-in policy rejects invalid triggers',()=>{
 assert.equal(dispatcherConfig().supervision,undefined);assert.deepEqual(dispatcherConfig({supervision:policy}).supervision,policy);
 for(const bad of [{calls:0},{seconds:-1},{similar:13},{timeoutMs:0},{limit:1}])assert.throws(()=>dispatcherConfig({supervision:{...policy,...bad}}));
});
test('simple reviewer must be independently approved and distinct from worker',()=>{
 const profile:RoutingPolicy['profiles'][number]={main:'p/main',coordinate:true,workers:['p/plan','p/simple','p/medium','p/high'],validators:['p/validator','p/main'],routine:'main',analysis:'high',planning:{simple:'none',medium:'medium',simpleValidator:'reviewer'},typeSafe:{endpoint:'https://example.test/v1/systemone',model:'local'}};
 const p:RoutingPolicy={mode:'active',profiles:[profile]};validateRouting(p);
 const roles={enabled:true,roles:{simple:{model:'p/simple'},medium:{model:'p/medium'},high:{model:'p/high'},dispatcher:{model:'p/plan'},validator:{model:'p/validator'},reviewer:{model:'p/main'}}};
 assert.equal(plannedRoute(p,roles,'p/main')?.simpleJudge,'p/main');roles.roles.reviewer.model='p/simple';assert.throws(()=>plannedRoute(p,roles,'p/main'));
});
