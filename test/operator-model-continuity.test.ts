import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { heavy } from "./heavy.js";

test("explicit model follows sessions, fresh contexts, handovers and process reopen; review/worker overrides do not", heavy(), async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "operator-continuity-"));
  try {
    const code = `
import assert from 'node:assert/strict';
import {PiRuntime} from './src/runtime/pi.ts';
import {OperatorModelPreferences} from './src/operator-model-selection.ts';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {Harness} from './src/harness.ts';
import {installCommands} from './src/commands.ts';
import {MemoryChannel} from './test/fakes.ts';
const home=process.env.TEST_HOME;
const models=await ModelRuntime.create(); models.checkAuth=async()=>true; models.hasConfiguredAuth=()=>true;
const available=models.getModels();
const a=available.find(m=>m.reasoning && m.provider==='anthropic'), b=available.find(m=>m.reasoning && m.provider==='openai');
assert.ok(a && b); const A=a.provider+'/'+a.id, B=b.provider+'/'+b.id;
const preferred=new OperatorModelPreferences(home+'/choice.json'); await preferred.load();
const options={cwd:home,sessionsDir:home+'/sessions',skillPaths:[],tools:[],personaSections:async()=>[],approvals:{mode:'off',tools:[]},modelDefaults:()=>({revision:0,model:A,thinking:'high'}),operatorSelection:preferred};
const make=(operatorSelection=preferred)=>{const r=new PiRuntime({...options,operatorSelection});r.modelRuntime=async()=>models;return r};
const runtime=make(); let first=await runtime.open('chat-one');
await first.seedHandover('Retained context');
await first.setModel(B); await preferred.set({model:B});
await first.setThinking('low'); await preferred.set({thinking:'low'});
const second=await runtime.open('chat-two'); assert.equal(second.status().model,B); assert.equal(second.status().thinking,'low');
assert.equal((await runtime.newChatDefaults()).model,B);
await first.dispose(); first=await runtime.open('chat-one',{fresh:true});
await first.seedHandover('Continue only the authorized task'); assert.equal(first.status().model,B);
first.session.prompt=async()=>{}; first.session.waitForIdle=async()=>{};
await first.prompt('review',{model:A,thinking:'high'}); assert.equal(preferred.get().model,B); assert.equal(first.status().model,B);
const scoped=await runtime.open('scoped'); await scoped.seedHandover('Scoped context');
await scoped.setModel(A); await scoped.setThinking('high');
scoped.session.prompt=async()=>{}; scoped.session.waitForIdle=async()=>{};
await scoped.prompt('scoped turn'); assert.equal(scoped.status().model,A); assert.equal(scoped.status().thinking,'high');
assert.equal(preferred.get().model,B); assert.equal(preferred.get().thinking,'low');
const scopedId=scoped.status().sessionId; await scoped.dispose();
const resumedScoped=await runtime.open('scoped',{sessionId:scopedId}); assert.equal(resumedScoped.status().model,A); await resumedScoped.dispose();
await preferred.set({model:B,thinking:'low'});
const superseded=await runtime.open('scoped',{sessionId:scopedId}); assert.equal(superseded.status().model,B); await superseded.dispose();
const worker=await runtime.open('subagent:test',{fresh:true}); assert.equal(worker.status().model,A);
await worker.setModel(A); assert.equal(preferred.get().model,B);
await worker.dispose(); await first.dispose(); await second.dispose();
const restored=new OperatorModelPreferences(home+'/choice.json'); await restored.load();
const reopened=await make(restored).open('chat-two'); assert.equal(reopened.status().model,B); assert.equal(reopened.status().thinking,'low');
await assert.rejects(reopened.setModel('missing/unregistered')); assert.equal(restored.get().model,B);
await reopened.dispose();
// Exercise the real authenticated command boundary, not a direct preference setter.
const commandRuntime=make(restored);
const harness=new Harness({runtime:commandRuntime,tickMs:60000,busyMode:'queue',log:()=>{}});
harness.onStateChange=async()=>{};
const channel=new MemoryChannel(); Object.defineProperty(channel,'name',{value:'console'}); harness.addChannel(channel);
installCommands({harness,operatorModelSelection:{get:()=>restored.get(),set:update=>restored.set(update),validateModel:ref=>commandRuntime.validateOperatorModel(ref)},approvals:{mode:'off',tools:[]},skills:()=>[],reloadSkills:async()=>{},admins:[],agent:'Test',restart:async()=>{}});
try {
 const send=async text=>{await harness.accept({sessionKey:'console:first',source:'channel',text,replyTo:{channel:'console',target:'first'}});await harness.drained()};
 await send('/model '+A); await send('/reasoning high');
 assert.equal(restored.get().model,A); assert.equal(restored.get().thinking,'high');
 assert.ok(channel.texts().some(text=>text==='model: '+A),'successful command acknowledgement');
 const switched=await harness.sessionFor('console:next'); assert.equal(switched.status().model,A); assert.equal(switched.status().thinking,'high');
 const disk=new OperatorModelPreferences(home+'/choice.json'); await disk.load(); assert.equal(disk.get().model,A);
 await harness.resetSession('console:first'); assert.equal((await harness.sessionFor('console:first')).status().model,A);
 await restored.set({model:'missing/removed'});
 await assert.rejects(harness.sessionFor('console:after-restart'), /unknown model/);
 const recover=async text=>{await harness.accept({sessionKey:'console:after-restart',source:'channel',text,replyTo:{channel:'console',target:'after-restart'}});await harness.drained()};
 await recover('/model missing/another'); assert.equal(restored.get().model,'missing/removed');
 await recover('/model '+B); assert.equal(restored.get().model,B);
 assert.equal((await harness.sessionFor('console:after-restart')).status().model,B);
} finally { await harness.stop(1000); }
console.log('CONTINUITY_OK');`;
    const result = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      env: { ...process.env, TEST_HOME: home, PI_CODING_AGENT_DIR: home }, timeout: 60000,
    });
    assert.match(result.stdout, /CONTINUITY_OK/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
