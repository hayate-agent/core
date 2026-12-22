import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectRebind} from '../src/worker-rebind.js';
import {allowsRetainedPlan, retainedWorkerRoles} from '../src/work-routing.js';
import {sequentialStrategy} from '../src/dispatcher-sequential.js';
import type {Execution} from '../src/execution.js';
import type {AgentRuntime} from '../src/types.js';

const worker={model:'p/new'},planner={model:'p/plan'};
const step={task:'verify output',role:'medium' as const,reason:'existing',evidence:'file'};
const binding={version:1 as const,main:'p/main',validator:'p/judge',planner:'p/plan',workers:['p/new','p/plan'],roleModels:{medium:'p/new'}};
const task={id:'a',recoverySession:'dispatch:a:old',checkpoint:JSON.stringify({v:1,plan:[step],outcomes:[],planner:{requested:planner}}),plannedRoute:{...binding,roleModels:{medium:'p/old',simple:'p/retained'},planning:{simple:'none',medium:'medium',simpleValidator:'medium'}},intent:{key:'step:a:0:medium',replay:'unsafe',route:{model:'p/old'}}} as Execution;
function fixture(){
 let calls=0;
 const entries=[{id:'one',role:'assistant',text:JSON.stringify({type:'toolCall',id:'call'})},{id:'two',role:'toolResult',text:JSON.stringify({type:'toolResult',toolCallId:'call',text:'private tool output'})}];
 const runtime={modelPreflight:async()=>({available:true,thinkingSupported:true}),retainedSessionHistory:async()=>({sessionId:'old',entries}),planDispatchHttp:async({prompt,requested,authorize}:any)=>{calls++;authorize();assert.equal(requested.model,planner.model);assert.doesNotMatch(prompt,/private tool output/);return {status:'ok',text:'{"next":"check artifact first"}'}}} as unknown as AgentRuntime;
 const strategy=sequentialStrategy({harness:{runtime},replacementPlan:()=>binding,roles:()=>({config:{enabled:true,roles:{medium:worker,dispatcher:planner}}})} as any);
 return {entries,runtime,calls:()=>calls,run:(t:Execution=task,request?:{fingerprint:string;evidence:string})=>strategy.rebind!(t,()=>{},request)};
}
test('inspection is read only; rebind requires fresh receipts and a tool-free planner',async()=>{
 const f=fixture(),before=structuredClone(task);const {fingerprint}=await f.run();assert.equal(f.calls(),0);
 const result=await f.run(task,{fingerprint,evidence:'verify previous effect'});assert.equal(result.worker.model,'p/new');assert.equal(result.worker.thinking,undefined);assert.equal(result.advice,'check artifact first');assert.equal(result.binding.roleModels?.simple,'p/retained');assert.deepEqual(result.binding.planning,task.plannedRoute?.planning);assert.deepEqual(task,before);
 f.entries[1]!.text+=' ';await assert.rejects(f.run(task,{fingerprint,evidence:'old'}),/Stale/);assert.equal(f.calls(),1);
 f.entries.pop();await assert.rejects(f.run(),/Incomplete/);
});
test('a later rollout can explicitly retain but never replace a migrated worker', () => {
  const pair = { model: 'p/new', thinking: 'medium' } as const;
  const pins = { simple: pair, medium: pair, high: { ...pair, model: 'p/high' } };
  const bound = { ...binding, planning: task.plannedRoute!.planning, workers: ['p/new','p/high','p/plan'],
    roleModels: { simple: 'p/new', medium: 'p/new', high: 'p/high' } };
  const migrated: Execution = { ...task, plannedRoute: bound, intent: { ...task.intent!, route: pair },
    rebind: { key: task.intent!.key, role: 'medium', previous: task.plannedRoute!, original: task.intent!.route!,
      session: task.recoverySession!, requestId: 'approved', evidence: 'checked', advice: 'continue', fingerprint: 'fp', at: 1 } };
  const next = { ...bound, workers: [...bound.workers, 'p/next'], roleModels: { ...bound.roleModels, medium: 'p/next' } };
  const live = { enabled: true, roles: { ...pins, medium: { ...pair, model: 'p/next' } } };
  const old = { ...pins, medium: { ...pair, model: 'p/old' } };
  assert.deepEqual(retainedWorkerRoles(migrated, old, { enabled: true, roles: pins }, () => bound)?.roles, pins);
  assert.equal(retainedWorkerRoles(migrated, old, live, () => next), undefined);
  assert.equal(retainedWorkerRoles(migrated, undefined, live, () => next), undefined);
  assert.equal(retainedWorkerRoles(migrated, live.roles, live, () => next), undefined);
  assert.equal(retainedWorkerRoles(migrated, { ...pins, medium: { ...pair, thinking: 'low' } }, live, () => next), undefined);
  assert.equal(retainedWorkerRoles({ ...migrated, checkpoint: undefined }, pins, live, () => next), undefined);
  assert.deepEqual(retainedWorkerRoles(migrated, pins, live, () => next)?.roles, pins);
  assert.ok(allowsRetainedPlan(bound, next, migrated.checkpoint, pair.model));
  assert.ok(!allowsRetainedPlan(bound, next, migrated.checkpoint, 'p/next'));
  assert.ok(!allowsRetainedPlan(bound, { ...next, validator: 'p/other' }, migrated.checkpoint));
  assert.ok(!allowsRetainedPlan(bound, { ...next, planner: 'p/other' }, migrated.checkpoint));
});

test('wrong step, missing evidence, and active assessment cannot migrate',async()=>{
 const f=fixture();await assert.rejects(f.run({...task,intent:{...task.intent!,key:'wrong'}}));
 await assert.rejects(f.run({...task,checkpoint:undefined}));
 await assert.rejects(f.run({...task,checkpoint:JSON.stringify({...JSON.parse(task.checkpoint!),assessment:{index:0}})}));
 await assert.rejects(inspectRebind(f.runtime,task,binding,worker,planner,step,()=>{throw Error('revoked')}),/revoked/);assert.equal(f.calls(),0);
});
