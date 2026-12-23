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
