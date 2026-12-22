import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPlanning, plannerFor } from '../src/planning-choice.js';
import { explicitCoding, validateRouting, routeWork, type RoutingPolicy } from '../src/work-routing.js';
import type { Harness } from '../src/harness.js';
import type { Dispatcher } from '../src/dispatcher.js';
import type { Inbound } from '../src/types.js';

const policy: RoutingPolicy = { mode:'active', profiles:[{ main:'p/main', routine:'main', analysis:'high', workers:['p/q','p/g','p/s','p/a'], validators:['p/g','p/o'], coordinate:true,
  typeSafe:{endpoint:'https://example.test/v1/systemone',model:'openjev-latest'}, planning:{simple:'none',medium:'medium',simpleValidator:'medium'} }] };

test('closed planner choices and conservative fallback', async () => {
  validateRouting(policy);
  const options = policy.profiles[0]!.planning!;
  assert.equal(plannerFor(options,'simple','do it'),'none');
  assert.equal(plannerFor(options,'simple','x'.repeat(4001)),'dispatcher');
  assert.equal(plannerFor({...options,simple:'medium'},'simple','do it'),'medium');
  const ac = new AbortController();
  for (const choice of [undefined, 'unknown', 'foreign']) {
    assert.equal(await classifyPlanning({choose:async()=>choice},'task',ac.signal),'unknown');
  }
  let calls = 0;
  const api = { choose:async()=>{calls++;return 'simple';} };
  for(const text of ['token=synthetic-secret', 'x'.repeat(16001)]) assert.equal(await classifyPlanning(api,text,ac.signal),'unknown');
  assert.equal(calls,0);
  ac.abort();await assert.rejects(classifyPlanning(api,'task',ac.signal));
});

test('coding bypasses Main, not guard, carrier or original authority', async () => {
  const input: Inbound = {source:'channel',operatorSurface:true,sessionKey:'s',id:'u',text:'Schreibe eine Python-Funktion double(x).',turn:{model:'p/main'}};
  assert.equal(explicitCoding('Welche Alternativen gibt es zu Python?'),false);
  const events:string[]=[];
  const harness={sessions:new Map([['s',{current:input,queue:[]}]]),admitFixedRead:async()=>{
    const {createHash}=await import('node:crypto');input.taskId='turn:'+createHash('sha256').update(JSON.stringify(['s','u'])).digest('hex');events.push('bind');return true;
  },guardTaskAuthority:()=>events.push('authority')} as unknown as Harness;
  const dispatcher={ready:true,plannedRoute:()=>policy.profiles[0],submitBound:async (_:string,id:string,text:string,task:string)=>{
    assert.match(id,/^coding:/);assert.equal(text,input.text);assert.equal(task,input.taskId);events.push('submit');return {id:'execution'};
  }} as unknown as Dispatcher;
  const deps={policy,harness,dispatcher,roles:()=>undefined,cwd:()=>'/tmp',guard:async()=>{events.push('guard');},observe:()=>{}};
  assert.equal(await routeWork(input,'p/main',new AbortController().signal,deps),'execution');
  assert.deepEqual(events,['guard','bind','authority','submit']);
});
