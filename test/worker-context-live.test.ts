import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { PiRuntime } from '../src/runtime/pi.js';

for (const key of ['dispatch:fixture:claim', 'matrix:fixture','dispatch:failed:summary']) test(`native token-aware history maintenance within one tool loop: ${key}`, async () => {
  const home=await mkdtemp(path.join(os.tmpdir(),'worker-inner-compact-'));
  const previous={HOME:process.env.HOME,PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR};
  process.env.HOME=home;process.env.PI_CODING_AGENT_DIR=path.join(home,'agent');
  const models=await ModelRuntime.create();
  let working=0,summaries=0,effects=0;
  models.registerProvider('bounded-fixture',{api:'openai-completions',baseUrl:'https://offline.invalid',apiKey:'offline-fixture',models:[{
    id:'worker',name:'Worker fixture',api:'openai-completions',reasoning:false,input:['text'],contextWindow:200000,maxTokens:4096,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
  }],streamSimple:(model,context)=>{
    const summary=context.messages.some(m=>m.role==='system' && typeof m.content==='string' && m.content.startsWith('You are a context summarization assistant.'));
    if(summary)summaries++;else working++;
    const tool=!summary&&working<=3;
    const message:any={role:'assistant',api:model.api,provider:model.provider,model:model.id,
      content:tool?[{type:'toolCall',id:'call-'+working,name:'plugin_evidence',arguments:{}}]:[{type:'text',text:summary?'Goal: authorized bounded fixture. Preserve performed effects; do not repeat them. Next: finish.':'DONE'}],
      usage:{input:summary?0:working>=2?9000:1000,output:20,cacheRead:0,cacheWrite:0,totalTokens:summary?20:working>=2?9020:1020,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:tool?'toolUse':summary&&key==='dispatch:failed:summary'?'length':'stop',timestamp:Date.now()};
    const stream=createAssistantMessageEventStream();queueMicrotask(()=>{stream.push({type:'done',reason:message.stopReason,message});stream.end();});return stream;
  }});
  const runtime=new PiRuntime({cwd:home,sessionsDir:path.join(home,'sessions'),skillPaths:[],model:'bounded-fixture/worker',
    compactionOwner:()=> 'harness',workerContextTokens:()=>8192,contextBudgets:()=>({mainContextTokens:8192,workerContextTokens:8192}),personaSections:async()=>[],approvals:{mode:'off',tools:[]},tools:['plugin_evidence'],
    pluginTools:()=>[{name:'plugin_evidence',description:'Return bounded evidence fixture',parameters:{type:'object',properties:{}},execute:async()=>{effects++;return ('evidence '+effects+'\n').repeat(3000);}}]});
  (runtime as any).modelRuntime=async()=>models;
  try {
    const wrapped:any=await runtime.open(key);
    const identity=wrapped.session.sessionId;
    // A tiny fixture needs an explicitly small retained tail to have a useful
    // cut point. Do not force compaction by pretending JSON bytes are tokens.
    wrapped.session.settingsManager.applyOverrides({compaction:{keepRecentTokens:512}});
    const answer=await wrapped.prompt('Perform the authorized bounded fixture, then return DONE.');
    assert.equal(answer,'DONE');assert.equal(effects,3,'no replay of tool effects');assert.equal(working,4);
    assert.ok(summaries>0,'summary model invoked before outer prompt finishes');
    const entries=wrapped.session.sessionManager.getEntries();
    assert.ok(entries.some((e:any)=>e.type==='compaction'),'durable native compaction entry');
    if(key==='dispatch:failed:summary')assert.ok(entries.some((e:any)=>e.type==='compaction' && e.details?.workerCheckpoint && e.summary.includes('Perform the authorized bounded fixture')),JSON.stringify(entries.filter((e:any)=>e.type==='compaction').map((e:any)=>[e.details,e.summary.slice(0,510)])));
    const receipts=entries.filter((e:any)=>e.type==='message'&&e.message.role==='toolResult');
    assert.equal(receipts.length,3,'all native call/result receipts retained on disk, not dropped');
    for(let i=1;i<=3;i++) {
      assert.ok(receipts.some((e:any)=>e.message.toolCallId==='call-'+i));
      assert.ok(entries.some((e:any)=>e.type==='message'&&e.message.role==='assistant'&&e.message.content.some((p:any)=>p.type==='toolCall'&&p.id==='call-'+i)),'matching original tool calls retained');
    }
    assert.equal(wrapped.session.sessionId,identity,'history maintenance does not replace conversation identity');
    await wrapped.dispose();
  } finally {
    for(const [name,value] of Object.entries(previous))value===undefined?delete process.env[name]:process.env[name]=value;
    await rm(home,{recursive:true,force:true});
  }
});
