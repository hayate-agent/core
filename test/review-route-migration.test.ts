import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ExecutionStore} from '../src/execution.js';
import {Dispatcher} from '../src/dispatcher.js';
import {executionControlRequest} from '../src/execution-control.js';
import {createDoneContract} from '../src/done-contract.js';
import {sequentialStrategy} from '../src/dispatcher-sequential.js';

test('a path lookup for a specific historical worktree returns to assessment exactly once without an answer or replay',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'lookup-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger.json'));await store.load();
 const parent='plugin:workspaces:room',original='Verify rollout and account for own checkout',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const route={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,route);
 const {token}=await store.claim(id),model={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`);
 await store.checkpoint(id,token!,JSON.stringify({v:1,planner:{requested:{model:route.planner}},plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract}}));
 await store.intent(id,token!,key,'unsafe',model);await store.workerSession(id,token!,`dispatch:${id}:${token}`);await store.observeExecution(id,token!,model);
 const text='Wie lautet der absolute Pfad des Redesign-Worktrees (Branch `topic`, Commit `c72f5889`), oder wurde er bereits entfernt? Ohne diese Angabe kann ich nichts löschen.';
 await store.ask(id,token!,text,false,false,{intentKey:key,report:'Rollout verified.\nSTEP-STATUS: question: '+text});
 const strategy=sequentialStrategy({store,roles:()=>undefined} as never),map=new Map([['sequential',strategy]]);
 const row=store.list()[0]!;
 for(const q of ['Darf ich den Worktree löschen?', 'Welchen Pfad soll ich für Commit c72f5889 verwenden?', 'Wo ist der Pfad für den Worktree, darf ich Commit c72f5889 löschen?']){
  assert.equal(strategy.refreshAssessment!({...row,question:{...row.question!,text:q},settledEffect:{key,result:'STEP-STATUS: question: '+q}},Date.now()),undefined);
 }
 assert.equal(strategy.refreshAssessment!({...row,recoverySession:'other'},Date.now()),undefined);
 await store.recover(map);const restored=store.list()[0]!;assert.equal(restored.status,'ready');assert.equal(restored.question,undefined);assert.equal(restored.intent,undefined);
 assert.deepEqual(restored.settledEffect,row.settledEffect);assert.equal(restored.recoveryGrant,undefined);
 const a=JSON.parse(restored.checkpoint!).assessment;assert.match(a.reply,/plugin_session_query/);assert.match(a.reply,/STEP-STATUS: progress:/);assert.equal(a.session,row.recoverySession);
 await store.recover(map);assert.equal(store.list()[0]!.checkpoint,restored.checkpoint);
});
test('corrected waiting report stays answerable in its own workspace, not a model migration',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'held-access-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger.json'));await store.load();
 const parent='plugin:workspaces:room',original='Publish project',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const route={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,route);
 const {token}=await store.claim(id),model={model:'p/simple'},key=`step:${id}:2:simple`,contract=createDoneContract(original,`dispatch:${id}:step:2`),report='a'.repeat(64);
 await store.intent(id,token!,key,'unsafe',model);
 const reply='Push failed: permission denied. PRIVATE REPORT';
 const cp={v:1,planner:{requested:{model:route.planner}},stepIds:[2],nextStepId:5,planHistory:{head:'b'.repeat(64),completed:4,segments:2,maxStepId:4},
 plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{2:contract},correction:{index:0,rounds:2,note:'check',decisionRevision:0},
 assessment:{index:0,reply,decisionRevision:0,session:`dispatch:${id}:${token}`,route:model,observed:model,tools:1,evidence:[{name:'bash',result:'401 PRIVATE',error:false}],attempts:1,outcomeDigest:report,receipt:{criteria:contract.version,report,attempts:1,invalid:0,result:'waiting'}}};
 await store.settleIntent(id,token!,key,reply,JSON.stringify(cp));
 await store.fail(id,token!,'assessment-waiting',{strategy:{version:1,replaySafe:false},assessmentHold:{step:0,state:'waiting',cause:'prerequisite'}});
 assert.match(store.events().at(-1)!.text,/Schritt 5:.*Schreibzugriff/);
 const d=new Dispatcher(store,sequentialStrategy({store} as never),1,async()=>{},()=>{});await d.start({schedule:false});d.kick=async()=>{};
 const [q]=d.pendingQuestions(parent);assert.match(q!.text,/Schreibzugriff/);
 const old=store.list()[0]!;
 const revised={...old,decisions:[{state:'applied' as const,revision:1,requestId:'chat-answer:old',text:'Write access to what?',recordedAt:1}],
   checkpoint:JSON.stringify({...cp,plannedRevision:1,assessment:{...cp.assessment,decisionRevision:1}})};
 assert.ok(d.decisionRef(revised),'older correction must not mask a newer settled report');
 const strategy=sequentialStrategy({store} as never);
 const review=strategy.refreshAssessment!(revised,Date.now());assert.ok(review);
 assert.equal(strategy.refreshAssessment!({...revised,checkpoint:review.checkpoint},Date.now()),undefined);assert.doesNotMatch(JSON.stringify(q),/PRIVATE/);
 assert.equal(q!.revision,'Schritt 5');assert.deepEqual(d.pendingQuestions('plugin:workspaces:other'),[]);
 assert.equal(d.decisionRef({...store.list()[0]!,checkpoint:JSON.stringify({...cp,assessment:{...cp.assessment,effectsUnknown:true}})}),undefined);
 await d.answerDecision(parent,id,q!.ref,'Use the configured access path');assert.equal(store.list()[0]!.status,'ready');
 assert.equal(store.list()[0]!.decisions?.length,1);assert.deepEqual(d.pendingQuestions(parent),[]);await d.stop();
});

test('an unbound CI wait gets one scoped review at runtime, no inferred CI result or replay',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'ci-review-')); t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger.json'));await store.load();
 const parent='plugin:workspaces:room',original='Check project',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const route={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,route);
 const {token}=await store.claim(id),model={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`),report='a'.repeat(64);
 await store.intent(id,token!,key,'unsafe',model);await store.workerSession(id,token!,`dispatch:${id}:${token}`);
 const cp={v:1,planner:{requested:{model:route.planner}},plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract},
 assessment:{index:0,reply:'CI pending',decisionRevision:0,session:`dispatch:${id}:${token}`,route:model,observed:model,tools:1,evidence:[],attempts:1,outcomeDigest:report,receipt:{criteria:contract.version,report,attempts:1,invalid:0,result:'waiting'}}};
 await store.settleIntent(id,token!,key,'CI pending',JSON.stringify(cp));
 await store.fail(id,token!,'assessment-waiting',{strategy:{version:1,replaySafe:false},assessmentHold:{step:0,state:'waiting',cause:'prerequisite'}});
 const strategy=sequentialStrategy({store,roles:()=>undefined} as never),prior=store.list()[0]!;
 assert.equal(await store.refreshTechnicalWait(prior,strategy),true);
 assert.equal(await store.refreshTechnicalWait(prior,strategy),false);
 assert.equal(store.list()[0]!.status,'ready');assert.equal(store.list()[0]!.decisions,undefined);
});

test('an internal validator question is never an operator decision and gets one scoped review',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'internal-review-')); t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger.json'));await store.load();
 const parent='plugin:workspaces:room',original='Check project',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const route={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,route);
 const {token}=await store.claim(id),model={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`),report='a'.repeat(64);
 await store.intent(id,token!,key,'unsafe',model);await store.workerSession(id,token!,`dispatch:${id}:${token}`);
 const cp={v:1,planner:{requested:{model:route.planner}},plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract},
 assessment:{index:0,reply:'CI pending',decisionRevision:0,mainClarification:true,session:`dispatch:${id}:${token}`,route:model,observed:model,tools:1,evidence:[],attempts:1,outcomeDigest:report,receipt:{criteria:contract.version,report,attempts:1,invalid:0}}};
 await store.checkpoint(id,token!,JSON.stringify(cp));await store.ask(id,token!,'technical question',true);
 const strategy=sequentialStrategy({store,roles:()=>undefined} as never),d=new Dispatcher(store,strategy,1,async()=>{},()=>{});
 await d.start({schedule:false});const row=store.list()[0]!;
 assert.equal(row.status,'ready');assert.equal(row.intent!.key,key);assert.equal(row.question,undefined);
 assert.deepEqual(d.pendingQuestions(parent),[]);assert.equal(JSON.parse(row.checkpoint!).technicalReviewReport,report);await d.stop();
});

test('ineligible retained question remains answerable by Main only after restart',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'retained-fallback-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'ledger.json'),store=new ExecutionStore(file);await store.load();
 const parent='plugin:workspaces:room',original='Check project',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const route={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,route);
 const {token}=await store.claim(id),model={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`),report='a'.repeat(64);
 await store.intent(id,token!,key,'unsafe',model);await store.workerSession(id,token!,`dispatch:${id}:${token}`);
 const cp={v:1,planner:{requested:{model:route.planner}},technicalReviewReport:report,plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract},
 assessment:{index:0,reply:'CI pending',decisionRevision:0,mainClarification:true,session:`dispatch:${id}:${token}`,route:model,observed:model,tools:1,evidence:[],attempts:1,outcomeDigest:report,receipt:{criteria:contract.version,report,attempts:1,invalid:0}}};
 await store.checkpoint(id,token!,JSON.stringify(cp));await store.ask(id,token!,'technical question',true);
 const restored=new ExecutionStore(file);await restored.load();
 const d=new Dispatcher(restored,sequentialStrategy({store:restored,roles:()=>undefined} as never),1,async()=>{},()=>{});
 await d.start({schedule:false});d.kick=async()=>{};
 assert.deepEqual(d.pendingQuestions(parent),[]);assert.deepEqual(d.pendingQuestions('plugin:workspaces:other'),[]);
 await assert.rejects(d.answerDecision(parent,id,'0'.repeat(64),'new evidence'));
 await d.answer(parent,id,restored.list()[0]!.question!.id,'new evidence');
 const row=restored.list()[0]!;assert.equal(row.question?.answer,'new evidence');assert.equal(row.status,'ready');assert.equal(row.intent?.key,key);
 assert.deepEqual(d.pendingQuestions(parent),[]);await d.stop();
});

test('owner updates a settled route only once, without replay or clearing the real hold',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'review-binding-')); t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'ledger.json'),store=new ExecutionStore(file);await store.load();
 const parent='room',original='Monitoring ausrollen',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const old={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,old);
 const {token}=await store.claim(id),route={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`),report='a'.repeat(64);
 await store.intent(id,token!,key,'unsafe',route);
 const checkpoint=JSON.stringify({v:1,planner:{requested:{model:old.planner}},plan:[{role:'simple',task:'Nach dem Deployment durch Team prüfen',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract},assessment:{index:0,reply:'',outputLimitWithoutText:true,session:`dispatch:${id}:${token}`,route,observed:route,tools:1,evidence:[],attempts:1,outcomeDigest:report,receipt:{criteria:contract.version,report,attempts:1,invalid:0,result:'blocked'}}});
 await store.settleIntent(id,token!,key,'',checkpoint);await store.fail(id,token!,'assessment-blocked',{strategy:{version:1,replaySafe:false},assessmentHold:{step:0,state:'blocked'}});
 const d=new Dispatcher(store,sequentialStrategy({store} as never),1,async()=>{},()=>{});await d.start({schedule:false});
 const live={...old,planner:'p/new',validator:'p/other',workers:['p/new','p/simple']};d.reviewRoute=()=>live;
 const call=(op:string,fields={})=>executionControlRequest(d,{op,id,parent,...fields});
 const info=await call('inspect-review-route') as any;
 const cmd={requestId:'once',fingerprint:info.fingerprint};
 d.reviewRoute=()=>({...live,validator:'p/unexpected'});await assert.rejects(call('migrate-review-route',cmd));
 d.reviewRoute=()=>live;await call('migrate-review-route',cmd);await call('migrate-review-route',cmd);
 const ref=d.decisionRef(store.list()[0]!);assert.ok(ref);
 await assert.rejects(d.answerDecision(parent,id,'0'.repeat(64),'no'));
 await assert.rejects(d.answerDecision('other',id,ref,'no'));
 await d.stop();
 const restored=new ExecutionStore(file);await restored.load();const after=restored.list()[0]!;
 assert.equal(after.status,'paused');assert.equal(after.assessmentHold?.cause,'ownership');assert.equal(after.checkpoint,checkpoint);assert.equal(after.reviewMigrations?.length,1);assert.deepEqual(after.plannedRoute,live);assert.equal(after.intent,undefined);
 const next=new Dispatcher(restored,sequentialStrategy({store:restored} as never),1,async()=>{},()=>{});await next.start({schedule:false});next.kick=async()=>{};
 const liveRef=next.decisionRef(restored.list()[0]!)!;assert.equal(liveRef,ref);
 const answer='Deployment bleibt extern.';await next.answerDecision(parent,id,ref,answer);await next.answerDecision(parent,id,ref,answer);
 await assert.rejects(next.answerDecision(parent,id,ref,'different'));
 assert.equal(restored.list()[0]!.decisions?.length,1);assert.equal(restored.list()[0]!.status,'ready');await next.stop();
});
