import test from "node:test";
import { heavy } from "./heavy.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** One real process per phase: a SIGKILL-equivalent exit is the only honest crash. */
const script = `
import assert from 'node:assert/strict';
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {ModelRuntime,SessionManager} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {PiRuntime} from './src/runtime/pi.ts';
import {ExecutionStore} from './src/execution.ts';
const home=process.env.TEST_HOME,phase=process.env.PHASE,mode=process.env.MODE;
const effects=home+'/effects.log',seen=[];
const models=await ModelRuntime.create({refreshOnCreate:false});
models.registerProvider('crash-fixture',{api:'openai-completions',baseUrl:'https://offline.invalid/v1',apiKey:'offline',
 models:[{id:'m',name:'fixture',reasoning:false,input:['text'],contextWindow:131072,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
 streamSimple:(model,context)=>{
  seen.push(JSON.stringify(context.messages));
  const first=!context.messages.some(m=>m.role==='toolResult');
  const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
   content:first?[{type:'toolCall',id:'call-1',name:'plugin_effect',arguments:{n:1}}]:[{type:'text',text:'continued'}],
   stopReason:first?'toolUse':'stop',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
  const s=createAssistantMessageEventStream();queueMicrotask(()=>{
   if(phase==='crash' && mode==='abort' && !first) {
    s.push({type:'error',reason:'aborted',error:{...message,stopReason:'aborted',content:[],errorMessage:'Request aborted'}});
   } else s.push({type:'done',reason:message.stopReason,message});
   s.end();});return s;}});
const runtime=new PiRuntime({cwd:home,sessionsDir:home+'/sessions',model:'crash-fixture/m',tools:['plugin_effect'],skillPaths:[],
 personaSections:async()=>[],approvals:{mode:'off',tools:[]},
 pluginTools:()=>[{name:'plugin_effect',description:'Irreversible fixture effect',parameters:{type:'object',properties:{n:{type:'number'}}},
  execute:async input=>{appendFileSync(effects,'effect '+JSON.stringify(input)+'\\n');
   if(mode==='unknown') process.exit(0); // effect happened, no durable result
   return 'effect done';}}]});
runtime.modelRuntime=async()=>models;
const store=new ExecutionStore(home+'/ledger.json');await store.load();
const session=await runtime.open('main');
if(phase==='crash'){
 await store.beginTurn('turn-1','main');
 const binding=await session.bindRecoveryTurn('turn-1','main');
 assert.ok(binding);writeFileSync(home+'/binding',JSON.stringify(binding));
 writeFileSync(home+'/session-file',session.status().sessionFile);
 await session.prompt('do the effect',{
  beforeToolDispatch:c=>store.recordTurnToolDispatch('turn-1','main',c.callId,c.name,c.input),
  afterToolExecution:async c=>{await store.recordTurnToolResult('turn-1','main',c.callId,c.name,c.result,c.isError);
   if(mode!=='abort') process.exit(0);}}).catch(error=>{if(mode!=='abort') throw error;});
 if(mode==='abort') {
  const saved=SessionManager.open(binding.sessionFile).getBranch().filter(e=>e.type==='message');
  assert.equal(saved.at(-1)?.message.stopReason,'aborted');
  assert.equal(saved.at(-2)?.message.role,'toolResult');
  process.exit(0);
 }
 throw Error('unreachable');
}
const file=readFileSync(home+'/session-file','utf8');
const binding=JSON.parse(readFileSync(home+'/binding','utf8'));
assert.equal(session.verifyRecoveryTurn('turn-1','main',binding),true);
assert.equal(session.verifyRecoveryTurn('other','main',binding),false);
assert.equal(session.verifyRecoveryTurn('turn-1','other',binding),false);
assert.equal(session.verifyRecoveryTurn('turn-1','main',{...binding,sessionId:'wrong'}),false);
assert.equal(session.verifyRecoveryTurn('turn-1','main',{...binding,sessionFile:file+'.wrong'}),false);
assert.equal(session.status().sessionFile,file);
const before=readFileSync(file,'utf8');
const hookBoundaryProven=session.recoveryHookBoundaryProven();
const owner={turnId:'turn-1',sessionKey:'main',boundSessionFile:file,hookBoundaryProven};
const hookCounts=()=>{try{return readFileSync(home+'/hooks.log','utf8').trim().split('\\n').length}catch{return 0}};
const hooksBefore=hookCounts();
const turn=store.turn('turn-1','main');
const decision=await session.recoverInterruptedResults(turn,owner);
const roles=SessionManager.open(file).getBranch().filter(e=>e.type==='message').map(e=>e.message.role);
let reply, hooksAfterRecovery, hooksAfterNormal;
if(decision.action==='attach'){
 const again=await session.recoverInterruptedResults(store.turn('turn-1','main'),owner);
 assert.equal(again.action,'attach');assert.equal(again.plan.append.length,0);
 reply=await session.prompt('next',{recoveryContinuation:{turnId:'turn-1'}});
 hooksAfterRecovery=hookCounts();
 if(mode==='hooks') { await session.prompt('normal prompt'); hooksAfterNormal=hookCounts(); }
}
console.log('RESULT '+JSON.stringify({decision:decision.action,reason:decision.reason,append:decision.plan?.append.length,
 states:turn?.toolEvidence?.calls.map(c=>c.state),roles,unchanged:readFileSync(file,'utf8')===before,reply,hookBoundaryProven,hooksBefore,hooksAfterRecovery,hooksAfterNormal,
 noSynthetic:seen.every(s=>!s.includes('No result provided')),recoveredVisible:seen.some(s=>s.includes('effect done'))}));
await session.dispose();process.exit(0);
`;

async function run(home: string, phase: string, mode = "") {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(), env: { ...process.env, TEST_HOME: home, PI_CODING_AGENT_DIR: home, PHASE: phase, MODE: mode }, timeout: 90000, maxBuffer: 1024 * 1024 });
  const line = stdout.split("\n").find(l => l.startsWith("RESULT "));
  return line ? JSON.parse(line.slice(7)) : undefined;
}
const effectCount = async (home: string) => (await readFile(path.join(home, "effects.log"), "utf8")).trim().split("\n").length;

test("real SDK recovery gates Fritz-like hooks and normal prompts still run them", heavy({ timeout: 200000 }), async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-hook-crash-")); t.after(() => rm(home, { recursive: true, force: true }));
  const hook = path.join(home, "hook.ts");
  await writeFile(hook, `import { appendFileSync } from 'node:fs';\nexport default pi => { for (const event of ['input','before_agent_start','agent_start','turn_start']) pi.on(event, () => { appendFileSync(${JSON.stringify(path.join(home, "hooks.log"))}, event + '\\n'); }); };\n`);
  await writeFile(path.join(home, "settings.json"), JSON.stringify({ extensions: [hook] }));
  await run(home, "crash", "hooks");
  const result = await run(home, "recover", "hooks");
  assert.equal(result.hookBoundaryProven, true);
  assert.equal(result.decision, "attach");
  assert.equal(result.reply, "continued");
  assert.equal(result.noSynthetic, true);
  assert.equal(await effectCount(home), 1);
  assert.ok(result.hooksBefore >= 4);
  assert.equal(result.hooksAfterRecovery, result.hooksBefore);
  assert.equal(result.hooksAfterNormal, result.hooksBefore + 4);
});

test("real SDK crash between durable ledger result and toolResult message_end: result attached once, effect not repeated", heavy({ timeout: 200000 }), async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-result-crash-")); t.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(await run(home, "crash"), undefined);
  assert.equal(await effectCount(home), 1);
  const result = await run(home, "recover");
  assert.equal(result.decision, "attach");
  assert.equal(result.append, 1);
  assert.deepEqual(result.states, ["settled"]);
  assert.deepEqual(result.roles.slice(-2), ["assistant", "toolResult"]);
  // The continued model request sees the exact durable result, not the SDK's synthetic orphan error.
  assert.equal(result.recoveredVisible, true);
  assert.equal(result.noSynthetic, true);
  assert.equal(result.reply, "continued");
  assert.equal(await effectCount(home), 1);
});

test("real SDK restart after an aborted inference keeps completed tool work and finishes in the same session", heavy({ timeout: 200000 }), async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-result-abort-")); t.after(() => rm(home, { recursive: true, force: true }));
  await run(home, "crash", "abort");
  const result = await run(home, "recover", "abort");
  assert.equal(result.decision, "attach");
  assert.equal(result.append, 0);
  assert.equal(result.recoveredVisible, true);
  assert.equal(result.noSynthetic, true);
  assert.equal(result.reply, "continued");
  assert.equal(await effectCount(home), 1);
});

test("real SDK crash after the effect but before its durable result: held fail-closed, transcript unchanged, no replay", heavy({ timeout: 200000 }), async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-result-unknown-")); t.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(await run(home, "crash", "unknown"), undefined);
  assert.equal(await effectCount(home), 1);
  const result = await run(home, "recover");
  assert.equal(result.decision, "hold");
  assert.equal(result.reason, "batch-unproven");
  assert.deepEqual(result.states, ["pending"]);
  assert.equal(result.unchanged, true);
  assert.equal(result.roles.at(-1), "assistant");
  assert.equal(await effectCount(home), 1);
});
