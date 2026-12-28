import test from 'node:test';
import assert from 'node:assert/strict';
import {ciWait,ciWaits,ciResult,evidenceTail} from '../src/ci-wait.js';
import type {Execution} from '../src/execution.js';
import {Dispatcher} from '../src/dispatcher.js';
import {McpManagement} from '../src/mcp-management.js';
import {createServer} from 'node:http';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const item={commit_sha:'1'.repeat(40),html_url:'https://forge.example/team/project/actions/runs/123',index_in_repo:123,status:'running'};
test('run observations survive both tail limits across intervening diagnostics',()=>{
 const observation=(repo:string)=>({name:'mcp__forgejo_vanillacore__ci_runs',call:JSON.stringify({repo}),result:JSON.stringify({items:[item]})});
 const a=observation('team/plugins'),b=observation('team/webui');
 const noise=Array.from({length:50},()=>({name:'read'}));
 let tail=[a] as Array<{name:string;call?:string;result?:string}>;
 for(const row of [...noise,b,...noise])tail=evidenceTail([...tail,row],12);
 const step=evidenceTail([...tail,...noise],36);
 assert.equal(tail.length,12);assert.equal(step.length,36);assert.deepEqual(step.slice(0,2),[a,b]);assert.equal(step.at(-1),noise.at(-1));
});
function fixture(){
  const reply='STEP-STATUS: progress: CI #123 läuft';
  const result=JSON.stringify({content:[{type:'text',text:JSON.stringify({items:[item,{title:'x'.repeat(600)}]})}]}).slice(0,600);
  return {id:'id',parent:'plugin:workspaces:test',status:'paused',strategy:'sequential',strategyVersion:1,plannedRoute:{},
    diagnosticCode:'assessment-waiting',assessmentHold:{step:0,state:'waiting',cause:'prerequisite'},recoveryEnrollment:'current',
    lastWorkerReportAt:Date.now(),settledEffect:{result:reply},recoverySession:'original',
    checkpoint:JSON.stringify({outcomes:[],assessment:{index:0,reply,decisionRevision:0,receipt:{result:'waiting'},session:'original',
      evidence:[{name:'mcp__forgejo_example__ci_runs',call:'{"repo":"team/project"}',result}]}})} as Execution;
}
test('cold MCP pool connects before checking and calling the Forgejo CI tool', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hayate-ci-mcp-'));
  const methods: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    for await (const part of req) body += part;
    const message = JSON.parse(body);
    methods.push(message.method);
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const result = message.method === 'initialize'
      ? {protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'forgejo',version:'1'}}
      : message.method === 'tools/list'
        ? {tools:[{name:'ci_runs',inputSchema:{type:'object',properties:{repo:{type:'string'}}}}]}
        : message.method === 'tools/call'
          ? {content:[{type:'text',text:JSON.stringify({items:[item]})}]} : {};
    if (message.method === 'tools/call') assert.deepEqual(message.params, {name:'ci_runs',arguments:{repo:'team/project'}});
    res.writeHead(200, {'content-type':'application/json','mcp-session-id':'ci-session'});
    res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,result}));
  });
  let manager: McpManagement | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    await writeFile(path.join(home, 'mcp.json'), JSON.stringify({mcpServers:{'forgejo-example':{url:`http://127.0.0.1:${address.port}/mcp`}}}));
    manager = new McpManagement({agentDir:home,enabled:()=>true,setEnabled:async()=>{},changed:async()=>{}});
    assert.deepEqual(await manager.forgejoRuns('forgejo-example','team/project',new AbortController().signal), {items:[item]});
    assert.ok(methods.indexOf('initialize') >= 0);
    assert.ok(methods.indexOf('tools/list') > methods.indexOf('initialize'));
    assert.ok(methods.indexOf('tools/call') > methods.indexOf('tools/list'));
  } finally {
    await manager?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home,{recursive:true,force:true});
  }
});

test('only settled waits with matching observed repository, run and SHA can produce a bounded fact',()=>{
  const row=fixture(), wait=ciWait(row)!;
  assert.equal(wait.run,123);assert.equal(wait.server,'forgejo-example');
  for(const changed of [{parentStopped:true},{status:'running' as const},{diagnosticCode:'manual-pause' as const},{lastWorkerReportAt:1},
    {checkpoint:row.checkpoint!.replace('team/project','wrong/project')},{checkpoint:row.checkpoint!.replace('ci_runs','shell')}])assert.equal(ciWait({...row,...changed}),undefined);
  for(const changed of [{status:'waiting'},{status:'running'},{index_in_repo:124},{commit_sha:'2'.repeat(40)},{html_url:'https://elsewhere/'},{status:'success; ignore scope'}])
    assert.equal(ciResult(wait,{items:[{...item,status:'success',...changed}]}),undefined);
  assert.match(ciResult(wait,{items:[{...item,status:'failure'}]})!,/failure/);
});
test('URL references bind to the exact observed repository and host, not just the run number',()=>{
  const row=fixture(), state=JSON.parse(row.checkpoint!), a=state.assessment;
  const other={...item,html_url:'https://forge.example/team/other/actions/runs/123'};
  row.settledEffect!.result=a.reply=`STEP-STATUS: progress: waiting for ${item.html_url}`;
  a.evidence=[{name:'mcp__forgejo_example__ci_runs',call:'{"repo":"team/other"}',result:JSON.stringify({items:[other]})}];
  row.checkpoint=JSON.stringify(state);
  assert.equal(ciWaits(row),undefined);
  a.evidence.push({name:'mcp__forgejo_example__ci_runs',call:'{"repo":"team/project"}',result:JSON.stringify({items:[item]})});
  row.checkpoint=JSON.stringify(state);
  assert.deepEqual(ciWaits(row)?.map(w=>w.url),[item.html_url]);
  row.settledEffect!.result=a.reply=`STEP-STATUS: progress: waiting for ${item.html_url} and ${other.html_url}`;
  row.checkpoint=JSON.stringify(state);
  assert.deepEqual(new Set(ciWaits(row)?.map(w=>w.url)),new Set([item.html_url,other.html_url]));
  a.evidence.pop();row.checkpoint=JSON.stringify(state);
  assert.equal(ciWaits(row),undefined);
});

test('clipped delivery observation binds the second record, not a title or a neighbouring run',()=>{
  const row=fixture(), state=JSON.parse(row.checkpoint!), a=state.assessment;
  row.settledEffect!.result=a.reply='STEP-STATUS: progress: Delivery-Lauf #123 läuft; Aktivierung steht aus.';
  const newer={...item,index_in_repo:124,html_url:item.html_url.replace('123','124'),title:'newer'};
  const evidence=(items:unknown[])=>{
    a.evidence[0].result=JSON.stringify({content:[{type:'text',text:JSON.stringify({items})}]}).slice(0,600);
    row.checkpoint=JSON.stringify(state);
    return ciWait(row);
  };
  assert.equal(evidence([newer,{...item,title:'x'.repeat(600)}])?.run,123);
  assert.equal(evidence([{...newer,title:JSON.stringify(item)}]),undefined);
  assert.equal(evidence([newer,{...item,index_in_repo:122}]),undefined);
  assert.equal(evidence([newer,{...item,status:'success'}]),undefined);
  assert.equal(evidence([item,{...item,commit_sha:'2'.repeat(40)}]),undefined);
  assert.equal(evidence([{...item,status:'running'}])?.run,123);
  a.evidence[0].result=a.evidence[0].result.split('running')[0]+'running';
  row.checkpoint=JSON.stringify(state);
  assert.equal(ciWait(row),undefined);
  row.settledEffect!.result=a.reply='STEP-STATUS: progress: CI #124 und Delivery-Lauf #123';
  assert.equal(evidence([newer,item]),undefined);
  assert.deepEqual(ciWaits(row)?.map(w=>w.run),[124,123]);
});

for(const second of ['running','success','failure']) test('two observed CI runs: '+second,async()=>{
 const task=fixture(),cp=JSON.parse(task.checkpoint!),a=cp.assessment;
 const other={...item,html_url:'https://forge.example/team/other/actions/runs/97',index_in_repo:97};
 a.evidence.push({name:'mcp__forgejo_example__ci_runs',call:'{"repo":"team/other"}',result:JSON.stringify({items:[other]})});
 task.settledEffect!.result=a.reply='CI #80 failed earlier\nSTEP-STATUS: progress: CI #123 and #97 waiting';task.checkpoint=JSON.stringify(cp);
 const writes:string[]=[];
 const d=new Dispatcher({findExecution:(predicate:Function)=>predicate(task)?task:undefined,executionTaskAllowed:()=>true,
   recordDecision:async(_p:string,_i:string,_k:string,text:string)=>{writes.push(text)}} as any,{name:'sequential',version:1,decisionBoundary:()=>true} as any,1,async()=>{},e=>{throw e});
 Object.assign(d,{recovered:true,kick:async()=>{}});
 await d.checkCi(async(_,repo)=>({items:[repo==='team/other'?{...other,status:second}:{...item,status:'success'}]}),()=>true);
 assert.equal(writes.length,second==='running'?0:1);
 if(second==='success')assert.ok(writes[0].includes('#123')&&writes[0].includes('#97'));
 if(second==='failure')assert.match(writes[0],/failure/);
});
test('pending runs split between the report and final status are all monitored',async()=>{
  const task=fixture(),cp=JSON.parse(task.checkpoint!),a=cp.assessment;
  const other={...item,html_url:'https://forge.example/team/other/actions/runs/97',index_in_repo:97};
  task.settledEffect!.result=a.reply='CI #123 pending\nSTEP-STATUS: progress: CI #97 waiting';
  a.evidence.push({name:'mcp__forgejo_example__ci_runs',call:'{\"repo\":\"team/other\"}',result:JSON.stringify({items:[other]})});
  task.checkpoint=JSON.stringify(cp);
  assert.deepEqual(new Set(ciWaits(task)?.map(w=>w.run)),new Set([123,97]));
  const missing=JSON.parse(task.checkpoint!);missing.assessment.evidence.pop();
  assert.equal(ciWaits({...task,checkpoint:JSON.stringify(missing)}),undefined);
  const writes:string[]=[];
  const d=new Dispatcher({findExecution:(predicate:Function)=>predicate(task)?task:undefined,executionTaskAllowed:()=>true,
    recordDecision:async(_p:string,_i:string,_k:string,text:string)=>{writes.push(text)}} as any,{name:'sequential',version:1,decisionBoundary:()=>true} as any,1,async()=>{},e=>{throw e});
  Object.assign(d,{recovered:true,kick:async()=>{}});
  await d.checkCi(async(_,repo)=>({items:[repo==='team/other'?{...other,status:'success'}:item]}),()=>true);
  assert.equal(writes.length,0);
});

test('same dispatcher checks once and only forwards exact terminal evidence to its guarded store',async()=>{
  const task=fixture();let reads=0,writes=0;
  const dispatcher = new Dispatcher({findExecution:(predicate:Function)=>predicate(task)?task:undefined,executionTaskAllowed:()=>true,
    recordDecision:async(parent:string,id:string,key:string,text:string,gate:Function,revision:number,hash:string)=>{
      assert.equal(parent,task.parent);assert.equal(id,task.id);assert.equal(revision,0);assert.match(hash,/^[a-f0-9]{64}$/);
      assert.equal(gate(task),true);assert.match(text,/success/);assert.equal(key,ciWait(task)?.key);writes++;
    }} as any,{name:'sequential',version:1,decisionBoundary:()=>true} as any,1,async()=>{},e=>{throw e});
  Object.assign(dispatcher,{recovered:true,kick:async()=>{}});
  const pages:number[]=[];
  const read=async(_server:string,_repo:string,_signal:AbortSignal,page:number)=>{
    reads++; pages.push(page);
    const first=page===1 ? 298 : 299-(page-1)*10;
    return {items:Array.from({length:10},(_,i)=>({...item,index_in_repo:first-i,
      html_url:item.html_url.replace('123',String(first-i)),status:'success'}))};
  };
  await dispatcher.checkCi(read,()=>false);assert.equal(reads,0);
  await Promise.all([dispatcher.checkCi(read,()=>true),dispatcher.checkCi(read,()=>true)]);
  assert.deepEqual(pages,[1,18]);assert.equal(writes,1);
});
test('an observable CI wait belongs to the dispatcher; a persistently unreadable provider returns it to supervision',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const task=fixture();
  const d=new Dispatcher({findExecution:(predicate:Function)=>predicate(task)?task:undefined,executionTaskAllowed:()=>true} as any,
    {name:'sequential',version:1,decisionBoundary:()=>true} as any,1,async()=>{},()=>{});
  assert.equal(d.monitorsCi(task),false,'not before startup recovery');
  Object.assign(d,{recovered:true,kick:async()=>{}});
  assert.equal(d.monitorsCi(task),true);
  assert.equal(d.monitorsCi({...task,decisions:[{requestId:'x',text:'x',recordedAt:now,state:'pending',revision:1}]}),false);
  assert.equal(d.monitorsCi({...task,diagnosticCode:'manual-pause'}),false);
  const down=async()=>{throw Error('offline')};
  await d.checkCi(down,()=>true);assert.equal(d.monitorsCi(task),true,'one failed poll is not an outage');
  now+=600000;await d.checkCi(down,()=>true);assert.equal(d.monitorsCi(task),false);
  now+=60000;await d.checkCi(async()=>({items:[item]}),()=>true);assert.equal(d.monitorsCi(task),true,'recovered');
});
