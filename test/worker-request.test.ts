import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {requestSize,payloadSize,workerRequest} from '../src/worker-request.js';
import {PiRuntime} from '../src/runtime/pi.js';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {createServer} from 'node:http';
import {correctionReportEvidence} from '../src/dispatcher-sequential.js';

test('tool-free corrections retain the complete bounded report; ordinary corrections can externalize it', async()=>{
 const report='start'+'x'.repeat(4000)+'middle finding'+'y'.repeat(3000)+'end';
 let calls=0;
 const brief=async(text:string)=>{calls++;assert.equal(text,report);return '[excerpt; read retained file]';};
 assert.equal(await correctionReportEvidence(report,true,brief),report);
 assert.equal(calls,0);
 assert.equal(await correctionReportEvidence(report,false,brief),'[excerpt; read retained file]');
 assert.equal(calls,1);
});

test('budget includes tool declarations, preserves authority and paired calls, and retains exact earlier results',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'req-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const messages:any[]=[{role:'system',content:'no writes',toolsAdded:[{name:'read',description:'schema'.repeat(1000)}]},{role:'user',content:'only read'}];
 for(let i=0;i<4;i++)messages.push({role:'assistant',content:[{type:'toolCall',id:String(i),name:'read',arguments:{}}]},
 {role:'toolResult',toolCallId:String(i),isError:i===1,content:[{type:'text',text:'receipt'+i+'x'.repeat(10000)}]});
 const summary=await workerRequest({messages} as any,dir,8192,false);
 assert.equal(summary.metrics.projected,0);assert.equal(summary.context.messages,messages);
 const copy=structuredClone(messages), {context,metrics}=await workerRequest({messages} as any,dir,8192);
 assert.deepEqual(messages,copy);assert.ok(metrics.tools>1400);assert.ok(metrics.estimatedTokens<metrics.beforeTokensEstimate);
 assert.equal(context.messages.length,messages.length);assert.equal(context.messages[0],messages[0]);assert.equal(context.messages[1],messages[1]);
 assert.equal(context.messages[5],messages[5]);assert.equal(context.messages.at(-1),messages.at(-1));
 const file=(context.messages[3] as any).content[0].text.match(/Read (.*?\.txt) in/)[1];assert.equal(await readFile(file,'utf8'),messages[3].content[0].text);
 assert.equal(requestSize(context.messages).estimatedTokens,metrics.estimatedTokens);assert.ok(metrics.overTarget>=0);
});

test('real SDK sends two correlated worker requests and measures the entire serialized provider payload without content',async()=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'worker-http-'));const received:number[]=[],metrics:any[]=[];
 const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;received.push(Buffer.byteLength(body));
  const first=received.length===1;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=(delta:unknown,finish_reason:string|null,usage?:unknown)=>res.write('data: '+JSON.stringify({id:'m',object:'chat.completion.chunk',model:'fixture',created:1,choices:[{index:0,delta,finish_reason}],usage})+'\n\n');
  send({role:'assistant',...(first?{tool_calls:[{index:0,id:'call_a',type:'function',function:{name:'plugin_fixture',arguments:'{}'}}]}:{content:'DONE'})},null);
  send({},first?'tool_calls':'stop',{prompt_tokens:first?711:839,completion_tokens:10,total_tokens:first?721:849});res.end('data: [DONE]\n\n');
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const addr=server.address();assert.ok(addr&&typeof addr!=='string');const models=await ModelRuntime.create();
  models.registerProvider('local-fixture',{api:'openai-completions',apiKey:'fixture',baseUrl:`http://127.0.0.1:${addr.port}/v1`,models:[{id:'fixture',name:'test',api:'openai-completions',reasoning:false,input:['text'],contextWindow:64000,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
  const runtime=new PiRuntime({cwd:home,sessionsDir:path.join(home,'sessions'),skillPaths:[],model:'local-fixture/fixture',requestMetric:m=>metrics.push(m),personaSections:async()=>['PRIVATE DATA'],approvals:{mode:'off',tools:[]},tools:['plugin_fixture'],pluginTools:()=>[{name:'plugin_fixture',description:'a fixture',parameters:{type:'object',properties:{}},execute:async()=> 'PRIVATE DATA'}]});
  (runtime as any).modelRuntime=async()=>models;
  const wrapped=await runtime.open('dispatch:test:claim');try{assert.equal(await wrapped.prompt('Read PRIVATE DATA'),'DONE');}finally{await wrapped.dispose();}
  assert.equal(received.length,2);assert.deepEqual(metrics.filter(m=>m.stage==='payload').map(m=>m.payloadBytes),received);
  assert.deepEqual(metrics.filter(m=>m.stage==='usage').map(m=>m.input),[711,839]);assert.equal(new Set(metrics.map(m=>m.request)).size,2);
  assert.equal(metrics.filter(m=>m.stage==='projection').length,2);assert.doesNotMatch(JSON.stringify(metrics),/PRIVATE DATA/);
  assert.equal(payloadSize({tools:[{name:'x'}]}).toolBytes,14);
 }finally{server.closeAllConnections();server.close();await rm(home,{recursive:true,force:true});}
});
