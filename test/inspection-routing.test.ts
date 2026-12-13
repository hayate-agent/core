import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Harness } from '../src/harness.js';
import { ExecutionStore } from '../src/execution.js';
import { Dispatcher } from '../src/dispatcher.js';
import { routeInspection } from '../src/inspection-routing.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';

for (const mode of ['inspect','small','serial','invalid','denied']) test(`host multi-target admission: ${mode}`,async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'inspect-'));
  const store=new ExecutionStore(path.join(dir,'ledger.json')); await store.load();
  const calls:string[]=[];let classifications=0;
  const runtime=Object.assign(new FakeRuntime(text=>{calls.push('main');return text}),{planDispatchHttp:async()=>{
    classifications++;return {status:'ok' as const,text:mode==='invalid'?'unknown':JSON.stringify({route:mode==='serial'?'direct':'parallel'})};
  }});
  let dispatcher:Dispatcher;
  const h:Harness=new Harness({runtime,executionStore:store,taskLifecycle:{enabled:true,explicitChatJobs:true},
    routeInspection:(input,signal)=>routeInspection(input,signal,h,dispatcher,runtime,{enabled:true,roles:{dispatcher:{model:'test/planner'}}},async()=>{if(mode==='denied')throw Error('policy')})});
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};
  dispatcher=new Dispatcher(store,{name:'direct',version:1,replaySafe:false,async execute(task){calls.push('worker');return 'checked'}},2,async()=>{},()=>{},key=>h.dependencyCheckpoint(key));
  await dispatcher.start();t.after(async()=>{await dispatcher.stop();await h.stop(0);await rm(dir,{recursive:true,force:true})});
  const text=mode==='small'?'Prüfe HV-A':`Prüfe die Patchstände auf HV-A und HV-B${mode==='serial'?' nacheinander':''}`;
  await h.accept({...msg(text,'owner'),id:'inspect',operatorSurface:true,deliveryMode:'steer'});await h.drained();
  assert.equal(classifications,mode==='small'?0:1);
  if(mode==='inspect') {const row=store.list()[0];assert.equal(row.input,text);assert.equal(row.dependency?.original,text);await dispatcher.waitForExecution(row.id);assert.deepEqual(calls,['worker']);}
  else {assert.equal(store.list().length,0);assert.deepEqual(calls,['main']);}
});
