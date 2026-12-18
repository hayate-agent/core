import test from "node:test";
import { heavy } from "./heavy.js";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";

// Each phase is a separate owner; the first exits after the durable tool result.
const script = `
import assert from 'node:assert/strict';
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {ModelRuntime,SessionManager} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {PiRuntime} from './src/runtime/pi.ts';
import {ExecutionStore} from './src/execution.ts';
import {StateStore} from './src/state.ts';
import {resolveLedgerStorage} from './src/ledger-storage.ts';
import {resolve} from 'node:path';
import {Harness} from './src/harness.ts';
const home=process.env.TEST_HOME, phase=process.env.PHASE, mode=process.env.MODE;
const shutdown=phase==='shutdown'||phase==='shutdown-again';
let ready; const reachedInference=new Promise(resolve=>{ready=resolve});
const models=await ModelRuntime.create({refreshOnCreate:false});
models.registerProvider('offline',{api:'openai-completions',baseUrl:'https://offline.invalid/v1',apiKey:'offline',
 models:[{id:'m',name:'fixture',reasoning:false,input:['text'],contextWindow:131072,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
 streamSimple:(model,context,options)=>{appendFileSync(home+'/inference','called\\n');const after=context.messages.at(-2)?.role==='toolResult'||context.messages.some(m=>m.role==='toolResult');const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content:after?[{type:'text',text:'continued after '+context.messages.filter(m=>m.role==='toolResult').map(m=>m.toolCallId).join(',')}]:[{type:'toolCall',id:'call-1',name:'plugin_effect',arguments:{}}],stopReason:after?'stop':'toolUse',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};const s=createAssistantMessageEventStream();
  if(shutdown && (after || mode==='generation')) {
    ready();
    const abort=()=>{s.push({type:'error',reason:'aborted',error:{...message,stopReason:'aborted',content:mode==='partial-tool'? [{type:'toolCall',id:'unexecuted-call',name:'plugin_effect',arguments:{}}] : [],errorMessage:'Request aborted'}});s.end()};
    if(options.signal.aborted) abort(); else options.signal.addEventListener('abort',abort,{once:true});
  } else queueMicrotask(()=>{const recovered=mode==='generation';s.push(recovered?{type:'done',reason:'stop',message:{...message,stopReason:'stop',content:[{type:'text',text:'continued generation'}]}}:{type:'done',reason:message.stopReason,message});s.end()});return s;}});
const runtime=new PiRuntime({cwd:home,sessionsDir:home+'/sessions',model:'offline/m',tools:['plugin_effect'],skillPaths:[],personaSections:async()=>[],approvals:{mode:'off',tools:[]},recallStep:async()=>{appendFileSync(home+'/run-start-hook','recall\\n');return ''},toolGuard:async()=>{appendFileSync(home+'/tool-call-hook','guard\\n')},pluginTools:()=>[{name:'plugin_effect',description:'fixture',parameters:{type:'object',properties:{}},execute:async()=>{appendFileSync(home+'/effects','effect\\n');return 'done';}}]});
runtime.modelRuntime=async()=>models;
const open=runtime.open.bind(runtime); let verified, decision, opens=0;
runtime.open=async (...args)=>{opens++;if(phase==='open-failure') throw Error('fixture open failure');const s=await open(...args);
 const verify=s.verifyRecoveryTurn.bind(s), recover=s.recoverInterruptedResults.bind(s), prompt=s.prompt.bind(s);
 s.verifyRecoveryTurn=(...a)=>{verified=verify(...a);return verified};
 s.recoverInterruptedResults=async (...a)=>{const r=await recover(...a);decision={action:r.action,reason:r.reason,owner:a[1]};return r};
 if(phase==='crash') s.prompt=async (text,opts)=>prompt(text,{...opts,afterToolExecution:async c=>{await opts.afterToolExecution(c);process.exit(0)}});
 return s;};
const journal=mode==='journal';
const engine=process.env.TEST_JOURNAL_ENGINE || resolve('test/journal-connector.mjs');
const ledger=new ExecutionStore(home+'/ledger.json',journal?{journalStateFile:home+'/state.json',storage:await resolveLedgerStorage({engine},home)}:{});await ledger.load();
const store=journal?{load:()=>ledger.takeJournalState(),capture:factory=>ledger.captureHost(factory)}:new StateStore(home+'/state.json');
if(phase!=='crash') ledger.acknowledgeTurn=async()=>{}; // retain settled evidence for assertions
const h=new Harness({runtime,executionStore:ledger,tickMs:60000,busyMode:'queue',taskLifecycle:{enabled:true,explicitChatJobs:true},beforeTurn:async()=>{appendFileSync(home+'/before-turn',phase+'\\n')},beforeRecoveryContinuation:async()=>{appendFileSync(home+'/recovery-admission',phase+'\\n')}});
if(journal) h.onChatAdmission=chat=>ledger.captureHost(()=>({version:1,paused:h.paused,busyMode:h.busyMode,sessions:h.snapshotSessions(false),pending:h.pendingInputs()}),chat);
h.onStateChange=()=>{if(phase==='checkpoint-failure' && h.pendingInputs().some(i=>i.recoverySession)){writeFileSync(home+'/checkpoint-failed','yes');throw Error('fixture checkpoint failure');}return store.capture(()=>({version:1,paused:h.paused,busyMode:h.busyMode,sessions:h.snapshotSessions(false),pending:h.pendingInputs()}));};
if(phase==='checkpoint-failure'){await h.submit({source:'channel',sessionKey:'main',text:'do it'});await new Promise(r=>setTimeout(r,1500));process.exit(0);}
if(phase==='crash') {await h.submit({source:'channel',sessionKey:'main',text:'do it'});await new Promise(r=>setTimeout(r,15000));throw Error('fixture did not crash');}
if(shutdown) {
 if(phase==='shutdown-again') {
  const saved=await store.load();h.restoreSessions(saved.sessions);h.restorePending(saved.pending);h.releaseRestored();
 } else await h.submit({source:'channel',sessionKey:'main',text:'do it',operatorSurface:true,replyTo:{channel:'fixture',target:'main'}});
 const keepAlive=setTimeout(()=>{throw Error('fixture never reached inference')},15000);
 await reachedInference;
 const pending=await h.stop(0,2000);
 await store.capture(()=>({version:1,paused:h.paused,busyMode:h.busyMode,sessions:h.snapshotSessions(false),pending}));
 assert.equal(pending.length,1);
 assert.equal(SessionManager.open(pending[0].recoverySession.sessionFile).getBranch().at(-1).message.stopReason,'aborted');
 clearTimeout(keepAlive);
 process.exit(0);
}
const state=await store.load();assert.ok(state?.pending?.length);const input=state.pending[0];assert.ok(input.recoverySession);assert.ok(input.executionTurnId);
const turnId=input.executionTurnId, transcriptFile=input.recoverySession.sessionFile, transcriptBefore=readFileSync(transcriptFile,'utf8');
const rejection=ledger.turn(turnId,'main')?.runRejectedAt;
if(phase==='mismatch') input.recoverySession.sessionFile += '.wrong';
h.restoreSessions(state.sessions);h.restorePending(state.pending);h.releaseRestored();
for(let i=0;i<200 && h.state('main').queue.length;i++) await new Promise(r=>setTimeout(r,20));
assert.equal(h.state('main').queue.length,0);await h.stop(1000,1000);
const after=readFileSync(transcriptFile,'utf8');
const originalPrompts=SessionManager.open(transcriptFile).getBranch().filter(e=>e.type==='message'&&e.message.role==='user').length;
console.log('RESULT '+JSON.stringify({verified,decision,opens,rejection,originalPrompts,unchanged:after===transcriptBefore,appendOnly:after.startsWith(transcriptBefore),turn:ledger.turn(turnId,'main')?.state,calls:ledger.turn(turnId,'main')?.toolEvidence?.calls.map(c=>c.id+':'+c.state),
 replies:h.state('main').outbox.map(e=>e.text),runContexts:after.split('\\n').filter(Boolean).map(l=>JSON.parse(l)).filter(e=>e.type==='custom_message'&&e.customType==='harness-run-context').length,toolResults:after.split('\\n').filter(Boolean).map(l=>JSON.parse(l)).filter(e=>e.type==='message'&&e.message.role==='toolResult').map(e=>e.message.toolCallId)}));process.exit(0);
`;

async function run(home: string, phase: string, mode = "") {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env: { ...process.env, TEST_HOME: home, PI_CODING_AGENT_DIR: home, PHASE: phase, MODE: mode }, timeout: 30000 });
  const result = stdout.split("\n").find(line => line.startsWith("RESULT "));
  return result ? JSON.parse(result.slice(7)) : undefined;
}
test("failed binding checkpoint never reaches inference or tool execution", heavy({ timeout: 30000 }), async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "harness-checkpoint-failure-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await run(home, "checkpoint-failure");
  assert.equal(await readFile(path.join(home, "checkpoint-failed"), "utf8"), "yes");
  await assert.rejects(access(path.join(home, "effects")), { code: "ENOENT" });
  await assert.rejects(access(path.join(home, "inference")), { code: "ENOENT" });
});
const fixtureHome = async (t: { after(fn: () => unknown): void }) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "harness-native-recovery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
};
for (const mode of ["separate", "journal"]) test(`native harness restart: verified binding continues the same turn without repeating the effect (${mode})`, heavy({ timeout: 70000 }), async t => {
  const home = await fixtureHome(t);
  await run(home, "crash", mode);
  assert.equal(await readFile(path.join(home, "inference"), "utf8"), "called\n");
  const result = await run(home, "match", mode);
  assert.equal(result.verified, true);
  assert.equal(result.decision.action, "attach");
  assert.equal(result.decision.owner.hookBoundaryProven, true);
  assert.equal(result.opens, 1);
  assert.equal(result.appendOnly, true);
  // The durable result is attached exactly once; the tool and its hooks never run again.
  assert.deepEqual(result.toolResults, ["call-1"]);
  assert.deepEqual(result.calls, ["call-1:settled"]);
  assert.equal(await readFile(path.join(home, "effects"), "utf8"), "effect\n");
  // Inference resumes once from the attached result and the same ledger turn settles.
  assert.equal(await readFile(path.join(home, "inference"), "utf8"), "called\ncalled\n");
  assert.equal(result.turn, "settled");
  // Tool-call hooks (approval/tool guard) ran once, in the crashed process only.
  assert.equal(await readFile(path.join(home, "tool-call-hook"), "utf8"), "guard\n");
  // The continuation resumes the same run: recall, its run-context snapshot and the
  // reserving beforeTurn ran once (crashed process); only fresh non-reserving
  // admission checks run for the new inference.
  assert.equal(await readFile(path.join(home, "run-start-hook"), "utf8"), "recall\n");
  assert.equal(result.runContexts, 1);
  assert.equal(await readFile(path.join(home, "before-turn"), "utf8"), "crash\n");
  assert.equal(await readFile(path.join(home, "recovery-admission"), "utf8"), "match\n");
});
for (const mode of ["settled-batch", "partial-tool", "generation"]) test(`native harness graceful shutdown: resumes ${mode} on the same ledger turn`, heavy({ timeout: 70000 }), async t => {
  const home = await fixtureHome(t);
  await run(home, "shutdown", mode);
  const result = await run(home, "match", mode);
  assert.equal(result.verified, true);
  assert.equal(result.decision.action, mode === "generation" ? "resume-generation" : "attach", JSON.stringify(result.decision));
  assert.equal(result.rejection, undefined, "a shutdown is not a runtime rejection");
  assert.equal(result.turn, "settled");
  assert.equal(result.appendOnly, true);
  assert.equal(result.originalPrompts, 1);
  if (mode === "generation") {
    assert.deepEqual(result.toolResults, []);
    assert.deepEqual(result.replies, ["continued generation"]);
    await assert.rejects(access(path.join(home, "effects")), { code: "ENOENT" });
  } else {
    assert.deepEqual(result.toolResults, ["call-1"]);
    assert.deepEqual(result.replies, ["continued after call-1"]);
    assert.equal(await readFile(path.join(home, "effects"), "utf8"), "effect\n");
  }
  assert.equal(await readFile(path.join(home, "before-turn"), "utf8"), "shutdown\n");
  assert.equal(await readFile(path.join(home, "recovery-admission"), "utf8"), "match\n");
});
for (const mode of ["settled-batch", "generation"]) test(`native harness: a second shutdown during recovery still resumes ${mode} without replay`, heavy({ timeout: 90000 }), async t => {
  const home = await fixtureHome(t);
  await run(home, "shutdown", mode);
  await run(home, "shutdown-again", mode);
  const result = await run(home, "match", mode);
  assert.deepEqual(result.replies, [mode === "generation" ? "continued generation" : "continued after call-1"]);
  assert.equal(result.originalPrompts, 1);
  assert.equal(result.turn, "settled");
  assert.equal(await readFile(path.join(home, "recovery-admission"), "utf8"), "shutdown-again\nmatch\n");
  if (mode === "settled-batch") assert.equal(await readFile(path.join(home, "effects"), "utf8"), "effect\n");
});
test("native harness restart: a loaded disk extension run-start hook is gated during continuation", heavy({ timeout: 70000 }), async t => {
  const home = await fixtureHome(t);
  await run(home, "crash");
  // A disk extension that would run (with its own effect) on every SDK run start.
  await mkdir(path.join(home, "extensions"), { recursive: true });
  await writeFile(path.join(home, "extensions", "prompt-hook.js"),
    `import {appendFileSync} from "node:fs";\nexport default function (pi) { appendFileSync(${JSON.stringify(path.join(home, "extension-loaded"))}, "loaded\\n"); pi.on("before_agent_start", () => { appendFileSync(${JSON.stringify(path.join(home, "hook"))}, "ran\\n"); }); }\n`);
  const result = await run(home, "match");
  assert.equal(result.verified, true);
  assert.equal(result.decision.action, "attach");
  assert.equal(result.decision.owner.hookBoundaryProven, true);
  assert.equal(result.appendOnly, true);
  assert.deepEqual(result.toolResults, ["call-1"]);
  assert.deepEqual(result.calls, ["call-1:settled"]);
  assert.equal(await readFile(path.join(home, "extension-loaded"), "utf8"), "loaded\n");
  assert.equal(result.turn, "settled");
  assert.equal(await readFile(path.join(home, "effects"), "utf8"), "effect\n");
  assert.equal(await readFile(path.join(home, "inference"), "utf8"), "called\ncalled\n");
  await assert.rejects(access(path.join(home, "hook")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(home, "run-start-hook"), "utf8"), "recall\n");
  assert.equal(await readFile(path.join(home, "before-turn"), "utf8"), "crash\n");
  assert.equal(await readFile(path.join(home, "tool-call-hook"), "utf8"), "guard\n");
});
for (const phase of ["mismatch", "open-failure"]) test(`native harness restart: ${phase} holds without replay`, heavy({ timeout: 70000 }), async t => {
  const home = await fixtureHome(t);
  await run(home, "crash");
  const result = await run(home, phase);
  assert.equal(await readFile(path.join(home, "effects"), "utf8"), "effect\n");
  assert.equal(result.opens, 1);
  assert.equal(result.unchanged, true);
  assert.equal(await readFile(path.join(home, "inference"), "utf8"), "called\n");
  assert.equal(result.turn, "settled");
  assert.equal(await readFile(path.join(home, "run-start-hook"), "utf8"), "recall\n");
  assert.equal(await readFile(path.join(home, "before-turn"), "utf8"), "crash\n");
  assert.equal(await readFile(path.join(home, "tool-call-hook"), "utf8"), "guard\n");
  if (phase === "open-failure") assert.equal(result.decision, undefined);
  else {
    assert.equal(result.verified, false);
    assert.equal(result.decision.action, "hold");
    assert.equal(result.decision.owner.hookBoundaryProven, false);
    assert.equal(result.decision.owner.boundSessionFile, undefined);
  }
});
