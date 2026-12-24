import test from 'node:test';
import assert from 'node:assert/strict';
import {guardDialog,interactionPlan,kinds} from '../src/dispatch-dialog.js';
import type {Execution, ExecutionStore} from '../src/execution.js';
import type {Inbound} from '../src/types.js';
import {dialogInspectPlugin} from '../src/dialog-inspect.js';
import type {PluginTool} from '../src/plugins.js';
const task={input:'Verify the selected source',id:'11111111-2222-4333-8444-555555555555'} as Execution;
const plan=(text:string,mode:string,kind:string,question='Use this source?')=>interactionPlan(task,question,text,mode,{} as ExecutionStore,async()=>kind);
test('ask never releases; uncertain answers and ambiguous approvals keep the question open',async()=>{
 for(const kind of kinds)assert.equal((await plan('Yes','ask',kind)).discuss,true);
 for(const text of ['Warum nicht MCP?','Welche Alternativen gibt es','Hast du schon geprüft','Yes, but only if ready','Why is this needed'])assert.equal((await plan(text,'answer','approval')).discuss,true);
 assert.equal((await plan('Ja','answer','approval','A oder B?')).discuss,true);
 assert.equal((await plan('No','answer','rejection')).discuss,false);
 assert.equal((await plan('Use internal','answer','amendment')).discuss,false);
 assert.equal((await plan('yes','answer','approval')).discuss,false);
 assert.equal((await plan('internal','answer','uncertain')).discuss,true);
 assert.equal((await plan('internal','confirm','uncertain')).discuss,false);
 assert.equal((await plan('why?','confirm','approval')).discuss,true);
});
test('generic assent does not select a permission request over a restrictive fallback',async()=>{
 const q='Darf ich für die Funktionsprüfung der Session-Defaults einen Test-Agenten in der produktiven WebUI anlegen (und danach wieder entfernen), oder soll ich die Prüfung auf die bestehenden Agenten beschränken, ohne deren Defaults dauerhaft zu ändern?';
 for(const mode of ['auto','answer','confirm','ask'])for(const kind of kinds){
  const r=await plan('Ja, machen.',mode,kind,q);
  assert.equal(r.discuss,true);
  assert.equal(r.kind,'clarification');
  if(mode!=='ask')assert.equal(r.proposal,q.split(', oder')[0]+'?');
 }
 assert.equal((await plan('Ja, bitte: '+q.split(', oder')[0]!.slice(9),'auto','uncertain',q)).discuss,false);
 for(const question of ['Darf ich A löschen, oder soll ich die Prüfung auf die bestehenden Agenten beschränken?'])
  for(const mode of ['auto','answer','confirm','ask'])for(const kind of kinds)for(const reply of ['Ja, machen.','JA MACHEN!', 'Ja, mach das.', 'Yes, do it']){
   const r=await plan(reply,mode,kind,question);
   assert.equal(r.discuss,true);assert.equal(r.kind,'clarification');
  }
 for(const reply of ['Ja','Ja, machen?','Ja, aber nur lokal.','Ja, machen. Nein!'])assert.equal((await plan(reply,'auto','approval',q)).discuss,true);
 for(const other of ['A oder B?', 'Darf ich A oder B löschen?', 'Darf ich nicht starten?', 'Darf ich starten? Darf ich löschen?', 'Darf ich starten, oder soll ich löschen?'])assert.equal((await plan('Ja, machen.','auto','approval',other)).discuss,true);
 for(const question of ['May I delete A rather than B?', 'Darf ich A löschen beziehungsweise B löschen?', 'Darf ich A löschen bzw. B löschen?']){
  for(const mode of ['auto','answer','confirm'])for(const kind of kinds)for(const reply of ['Ja, machen.','Ja'])
   assert.equal((await plan(reply,mode,kind,question)).discuss,true);
 }
 assert.equal((await plan('Ja, machen.','ask','approval',q)).discuss,true);
});
test('dialogue cannot answer the question itself, write or spawn another task',()=>{
 const input={dispatchDialog:{id:task.id,ref:'f'.repeat(64),kind:'investigation'}} as Inbound;
 guardDialog(input,'plugin_dispatch',{id:task.id,action:'status'});
 for(const action of ['submit','pause','cancel','resume','answer','decide'])assert.throws(()=>guardDialog(input,'plugin_dispatch',{id:task.id,action}));
 assert.throws(()=>guardDialog(input,'plugin_dispatch',{id:'other',action:'status'}));
 for(const tool of ['bash','edit','write','plugin_work','plugin_background_job','codemode'])assert.throws(()=>guardDialog(input,tool,{}));
});
test('read-only connector inspection reuses the live MCP read-only gate',async()=>{
 let tool!:PluginTool;
 const plugin=dialogInspectPlugin(key=>key==='room'?{list:async()=>[],call:async(name,args,options)=>{assert.equal(options?.readOnly,true);return 'found';}}:undefined);
 await plugin.activate({registerTool:(t:PluginTool)=>{tool=t;}} as never);
 assert.equal(await tool.execute({tool:'read'},{sessionKey:'room'}),'"found"');
 await assert.rejects(tool.execute({tool:'read'},{sessionKey:'other'}));
});
