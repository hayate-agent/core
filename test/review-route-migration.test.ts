import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ExecutionStore} from '../src/execution.js';
import {Dispatcher} from '../src/dispatcher.js';
import {executionControlRequest} from '../src/execution-control.js';
import {createDoneContract} from '../src/done-contract.js';
import {pendingReviewStep,sequentialStrategy} from '../src/dispatcher-sequential.js';

for (const result of ['waiting','blocked']) test(`pending steering after control model drift: ${result} report resumes exactly once`, async t => {
 const dir=await mkdtemp(path.join(tmpdir(),'route-refresh-'));
 const store=new ExecutionStore(path.join(dir,'ledger.json'));await store.load();
 const parent='room',original='Verify publication',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const old={version:1 as const,main:'p/main',planner:'p/old',validator:'p/old',workers:['p/old','p/simple'],roleModels:{simple:'p/simple',high:'p/old'}};
 const live={...old,planner:'p/new',validator:'p/new',workers:['p/new',...old.workers]};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,old);
 const {token}=await store.claim(id),route={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`),report='a'.repeat(64);
 await store.intent(id,token!,key,'unsafe',route);
 const checkpoint=JSON.stringify({v:1,planner:{requested:{model:old.planner}},plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract},
   correction:{index:0,rounds:3,note:'check',decisionRevision:0},assessment:{index:0,decisionRevision:0,reply:'Published',session:`dispatch:${id}:${token}`,route,observed:route,tools:1,evidence:[],attempts:1,outcomeDigest:report,receipt:{criteria:contract.version,report,attempts:1,invalid:0,result}}});
 await store.settleIntent(id,token!,key,'Published',checkpoint);
 await store.fail(id,token!,'assessment-blocked',{strategy:{version:1,replaySafe:false},assessmentHold:{step:0,state:'blocked'}});
 await store.recordDecision(parent,id,'new-facts','Inspect the existing receipt');
 const row=store.list()[0]!;
 assert.ok(pendingReviewStep(row));
 for (const change of [{parentStopped:true},{ownershipHold:true},{decisions:[]},{settledEffect:undefined},{question:{id:'unanswered'}},{checkpoint:checkpoint.replace('Published','Changed')}])
   assert.equal(pendingReviewStep({...row,...change} as typeof row),undefined);
 const strategy=sequentialStrategy({store} as never);let claims=0;
 strategy.execute=async task=>{claims++;assert.equal(task.id,id);assert.equal(task.checkpoint,checkpoint);assert.deepEqual(task.plannedRoute,live);throw new Error('test boundary')};
 const d=new Dispatcher(store,strategy,1,async()=>{},()=>{});
 t.after(async()=>{await d.stop();await rm(dir,{recursive:true,force:true,maxRetries:3});});
 d.reviewRoute=()=>({...live,roleModels:{simple:'p/changed'}});await d.start();assert.equal(claims,0);
 d.reviewRoute=()=>({...live,classifierBinding:'changed'});await d.kick();assert.equal(claims,0);
 d.reviewRoute=()=>live;await Promise.all([d.kick(),d.kick()]);await d.waitForExecution(id);
 assert.equal(claims,1);assert.equal(store.list().length,1);assert.deepEqual(store.list()[0]!.reviewMigrations?.map(m=>m.previous),[old]);
});

test('a bound reply to a mixed environment question reopens review, not permission',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'dialog-review-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger.json'));await store.load();
 const parent='plugin:workspaces:room',original='Visual check with local test data. No live posts.',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const route={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,route);
 const {token}=await store.claim(id),model={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`);
 await store.checkpoint(id,token!,JSON.stringify({v:1,planner:{requested:{model:route.planner}},plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract}}));
 await store.intent(id,token!,key,'unsafe',model);await store.workerSession(id,token!,`dispatch:${id}:${token}`);await store.observeExecution(id,token!,model);
 const text='Darf ich Testdaten lokal oder auf Staging anlegen, oder nicht auf dem Live-Board?';
 await store.ask(id,token!,text,false,false,{intentKey:key,report:'Verified login.\nSTEP-STATUS: question: '+text});
 const strategy=sequentialStrategy({store,roles:()=>undefined} as never);
 const d=new Dispatcher(store,strategy,1,async()=>{},()=>{});await d.start({schedule:false});d.kick=async()=>{};t.after(()=>d.stop());
 const [q]=d.pendingQuestions(parent);assert.ok(q);
 assert.equal(await d.reviewDiscussion(parent,id,'a'.repeat(64),'Ja, machen!'),false);
 assert.equal(await d.reviewDiscussion(parent,id,q.ref,'Warum?'),false);
 assert.equal(await d.reviewDiscussion(parent,id,q.ref,'Ja, machen!'),true);
 assert.equal(await d.reviewDiscussion(parent,id,q.ref,'Ja, machen!'),false);
 const row=store.list()[0]!;assert.equal(row.status,'ready');assert.equal(row.question,undefined);assert.equal(row.recoveryGrant,undefined);assert.equal(row.intent,undefined);
 assert.match(JSON.parse(row.checkpoint!).assessment.reply,/NOT approval/);assert.equal(row.decisions,undefined);
});
for(const dashboard of [false,true,'integration'])test('a technical lookup returns to assessment once without an answer or replay, dashboard='+dashboard,async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'lookup-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new ExecutionStore(path.join(dir,'ledger.json'));await store.load();
 const parent='plugin:workspaces:room',original='Verify rollout and account for own checkout',taskId='turn:'+'a'.repeat(64),taskRef=await store.enrollTask(parent,taskId,original,taskId,'operator',1,true);
 const route={version:1 as const,main:'p/main',planner:'p/plan',validator:'p/judge',workers:['p/plan','p/simple'],roleModels:{simple:'p/simple'}};
 const {id}=await store.submit(parent,'one',original,'sequential',1,{taskId,taskRef,original,depth:0},undefined,undefined,undefined,route);
 const {token}=await store.claim(id),model={model:'p/simple'},key=`step:${id}:0:simple`,contract=createDoneContract(original,`dispatch:${id}:step:0`);
 await store.checkpoint(id,token!,JSON.stringify({v:1,planner:{requested:{model:route.planner}},plan:[{role:'simple',task:'verify',reason:'verify',evidence:'status'}],outcomes:[],contracts:{0:contract}}));
 await store.intent(id,token!,key,'unsafe',model);await store.workerSession(id,token!,`dispatch:${id}:${token}`);await store.observeExecution(id,token!,model);
 const text=dashboard==='integration'?'Wie ist Hermes im Dashboard angebunden (Agent-ID, Adapter-Endpoint oder Konfigurationsort), damit ich seine Läufe lesend prüfen kann?':dashboard?'Wie lautet die URL des zentralen Dashboards, dessen Live-Assets und aktive Version ich rein lesend prüfen soll?':'Wie lautet der absolute Pfad des Redesign-Worktrees (Branch `topic`, Commit `c72f5889`), oder wurde er bereits entfernt? Ohne diese Angabe kann ich nichts löschen.';
 await store.ask(id,token!,text,false,false,{intentKey:key,report:'Rollout verified.\nSTEP-STATUS: question: '+text});
 const strategy=sequentialStrategy({store,roles:()=>undefined,runtimeProvenance:()=>({dashboardOrigin:'https://example.test'})} as never),map=new Map([['sequential',strategy]]);
 const row=store.list()[0]!;
 for(const q of ['Wie soll Hermes im Dashboard angebunden werden?', 'Wie ist Hermes im Dashboard angebunden und darf ich ihn neu registrieren?', 'Wie ist Hermes im Dashboard angebunden (Token)?', 'Darf ich den Worktree löschen?', 'Welchen Pfad soll ich für Commit c72f5889 verwenden?', 'Wo ist der Pfad für den Worktree, darf ich Commit c72f5889 löschen?']){
  assert.equal(strategy.refreshAssessment!({...row,question:{...row.question!,text:q},settledEffect:{key,result:'STEP-STATUS: question: '+q}},Date.now()),undefined);
 }
 const d=new Dispatcher(store,strategy,1,async()=>{},()=>{});await d.start({schedule:false});d.kick=async()=>{};t.after(()=>d.stop());
 for(const verdict of ['invalid','{"decision":"no"}']){
  await d.reviewPendingQuestions(async()=>verdict);
  assert.equal(store.list()[0]!.question?.id,row.question!.id,'no subject-based release');
 }
 assert.equal(strategy.refreshAssessment!({...row,recoverySession:'other'},Date.now(),{kind:'internal'}),undefined);
 let calls=0;
 await d.reviewPendingQuestions(async prompt=>{calls++;assert.equal(JSON.parse(prompt.split('\n').at(-1)!).question,text);return '{"decision":"yes"}'});
 await d.reviewPendingQuestions(async()=>assert.fail('settled question classified twice'));
 assert.equal(calls,1);
 const restored=store.list()[0]!;assert.equal(restored.status,'ready');assert.equal(restored.question,undefined);assert.equal(restored.intent,undefined);
 assert.deepEqual(restored.settledEffect,row.settledEffect);assert.equal(restored.recoveryGrant,undefined);
 const a=JSON.parse(restored.checkpoint!).assessment;assert.ok(a.reply.startsWith(row.settledEffect!.result));assert.match(a.reply,/STEP-STATUS: progress:/);assert.equal(a.session,row.recoverySession);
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
