import test from 'node:test';
import assert from 'node:assert/strict';
import {ciWait,ciResult} from '../src/ci-wait.js';
import type {Execution} from '../src/execution.js';
import {Dispatcher} from '../src/dispatcher.js';
import {McpManagement} from '../src/mcp-management.js';
import {createServer} from 'node:http';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const item={commit_sha:'1'.repeat(40),html_url:'https://forge.example/team/project/actions/runs/123',index_in_repo:123,status:'running'};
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
