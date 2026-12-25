import test from 'node:test';
import assert from 'node:assert/strict';
import {guardDialog,interactionPlan,kinds,semanticInteractionJudge} from '../src/dispatch-dialog.js';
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
test('semantic intent distinguishes emphasis from counterquestions without losing verbatim replies',async()=>{
 const question='Darf ich in der Konversation „WebUI Fixes“ einen kurzen Testlauf starten?';
 for (const [reply,kind,discuss] of [['JA?!','approval',false],['NEIN?!','rejection',false],['Ja?','uncertain',true],['Das ist nötig?!','clarification',true],['Und der Test?!','investigation',true],['Die URL ist https://example.test/?a=b','answer',false]] as const) {
  const judge=semanticInteractionJudge(async prompt=>{
   const state=JSON.parse(prompt.split('\n').at(-1)!);
   assert.equal(state.reply,reply);assert.equal(state.mode,'answer');assert.equal(state.question,question);
   return JSON.stringify({kind});
  });
  const result=await interactionPlan(task,question,reply,'answer',{} as ExecutionStore,judge);
  assert.equal(result.kind,kind);assert.equal(result.discuss,discuss);
 }
 for(const body of ['approval','{"kind":"approval","extra":1}','{"kind":"oops"}'])
  assert.equal((await interactionPlan(task,question,'JA?!','answer',{} as ExecutionStore,semanticInteractionJudge(async()=>body))).discuss,true);
 assert.equal((await plan('JA?!','auto','approval',question)).discuss,false);
 assert.equal((await plan('JA?!','answer','approval','Live oder lokal?')).discuss,true);
 assert.equal((await plan('JA?!','ask','approval',question)).discuss,true);
});
test('confirm keeps counterquestions open without blocking emphatic decisions',async()=>{
 for(const reply of ['Really?','Das ist nötig?!','Ja？'])for(const kind of ['clarification','uncertain']){
  const result=await plan(reply,'confirm',kind);
  assert.equal(result.discuss,true,`${reply}: ${kind}`);
  assert.equal(result.kind,kind);
 }
 assert.equal((await interactionPlan(task,'Use this source?','Really?','confirm',{} as ExecutionStore)).discuss,true);
 assert.equal((await plan('JA?!','confirm','approval')).discuss,false);
 assert.equal((await plan('NEIN?!','confirm','rejection')).discuss,false);
 assert.equal((await plan('internal','confirm','uncertain')).discuss,false);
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
test('auto: a named alternative answers only the bound worker, even with an uncertain classifier',async()=>{
 const question='Soll der Central-Pi-Header den Namen des Workspace-Agenten anzeigen (dann ist eine Client-Änderung nötig), oder bleibt er bei `Local PI` (dann passe ich nur die Testerwartung an)?';
 const worker={...task,question:{id:'q',text:question,worker:{intentKey:'step',session:'worker'}}};
 const check=(text:string,kind='uncertain',q=question,mode='auto')=>interactionPlan(worker,q,text,mode,{} as ExecutionStore,async()=>kind);
 for(const kind of ['answer','uncertain'])for(const text of ['Name des Workspace-Agenten.','Local PI','`Local PI`!']){
  const r=await check(text,kind);assert.equal(r.discuss,false);assert.equal(r.kind,'answer');
 }
 for(const text of ['Warum Local PI?','Nicht Local PI','Local PI vielleicht','Name','Client-Änderung','Ja','Workspace-Agent','Local PI oder Name des Workspace-Agenten'])assert.equal((await check(text)).discuss,true,text);
 for(const kind of ['investigation','objection','clarification'])assert.equal((await check('Local PI',kind)).discuss,true);
 for(const [text,prompt] of [['production database','Should I delete the production database or keep it?'],['production database','Delete production database or keep it?'],['den Server','Soll ich den Server löschen oder behalten?'],['Workspace-Agenten','Soll der Header den Namen des Workspace-Agenten anzeigen oder bleibt er bei Local PI?']])
  assert.equal((await check(text!,'answer',prompt)).discuss,true);
 for(const q of ['Options: delete database or keep it?','Delete database or keep it?'])
  assert.equal((await check('delete database','answer',q)).discuss,true);
 assert.equal((await check('Delete database','uncertain','Label: Delete database | Keep database?')).discuss,true);
 assert.equal((await check('Green','uncertain','Label: Green | Green?')).discuss,true);
 assert.equal((await check('Local PI','answer',question,'ask')).discuss,true);
 assert.equal((await check('Local PI','answer','Local PI red or Local PI blue?')).discuss,true);
 assert.equal((await check('Local PI','answer','Darf ich Local PI löschen oder warten?')).discuss,true);
 assert.equal((await plan('Local PI','auto','answer',question)).discuss,true);
});
test('an explicit scope objection closes a bound worker question without approving the extra work',async()=>{
 const question='Soll eine zusätzliche Ansicht erscheinen?';
 const worker={...task,question:{id:'q',text:question,worker:{intentKey:'step',session:'worker'}}};
 for(const body of ['Warum? Danach ist nicht gefragt worden!', 'DAS HATTE ICH BEREITS BEANTWORTET?! ICH HABE KEIN DERARTIGES REQUIREMENT GEHABT?!', 'Das habe ich nicht beauftragt.', 'I did not ask for this!']){
  const r=await interactionPlan(worker,question,body,'auto',{} as ExecutionStore,async()=> 'clarification');
  assert.equal(r.discuss,false,body);assert.equal(r.kind,'rejection');
  assert.equal((await interactionPlan(worker,question,body,'ask',{} as ExecutionStore)).discuss,true);
 }
 for(const body of ['Warum?', 'Danach ist nicht gefragt worden?', 'Das habe ich nicht beauftragt. Mach aber bitte X.', 'Was ist damit gemeint?'])
  assert.equal((await interactionPlan(worker,question,body,'auto',{} as ExecutionStore)).discuss,true);
});
test('judge and discussion receive the bound mandate, active step, decisions and operator history',async()=>{
 const row={...task,input:'Verify the board',dependency:{original:'No real posts',steering:['Read-only live']},decisions:[{text:'Deployment verified',revision:3,state:'applied'}],checkpoint:JSON.stringify({plan:[{task:'Check editor',evidence:'screenshot'}],outcomes:[],plannedRevision:3})} as Execution;
 let seen='';const result=await interactionPlan(row,'Which environment?','Why?','auto',{} as ExecutionStore,async s=>{seen=s;return 'clarification'},[{question:'Prior?',reply:'Only isolated',state:'applied'}]);
 for(const field of ['No real posts','Check editor','Deployment verified','Only isolated','Read-only live']){assert.ok(seen.includes(field));assert.ok(result.instructions.includes(field))}
 assert.equal(result.discuss,true);
 let calls=0;await interactionPlan({...row,input:'token=synthetic-secret'},'Which?','Why?','auto',{} as ExecutionStore,async()=>{calls++;return 'answer'});assert.equal(calls,0);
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
