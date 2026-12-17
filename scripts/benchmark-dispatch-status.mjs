// node --import tsx scripts/benchmark-dispatch-status.mjs
// Optional argument: path to the ledger connector module used in production.
// Same SDK, scripted offline model, disk sessions and status tool. Warm turns
// exclude setup and production channel/inbox persistence; not a live LLM test.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { PiRuntime } from '../src/runtime/pi.ts';
import { resolveLedgerStorage } from '../src/ledger-storage.ts';
import { ExecutionStore } from '../src/execution.ts';
import { dispatcherPlugin } from '../src/builtin-plugins/dispatcher-plugin.ts';
import { Harness } from '../src/harness.ts';
import { MemoryChannel, msg } from '../test/fakes.ts';

const cwd = await mkdtemp(path.join(os.tmpdir(), 'dispatch-status-'));
process.env.PI_CODING_AGENT_DIR = cwd;
process.env.PI_OFFLINE = '1';
const models = await ModelRuntime.create({credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false});
const faux = fauxProvider({tokensPerSecond: 1000000});
models.registerNativeProvider(faux.provider);
const model = faux.getModel();
const engine = process.argv[2] && path.resolve(process.argv[2]);
const store = new ExecutionStore(path.join(cwd, 'ledger.json'), {storage:await resolveLedgerStorage({engine},cwd)});
let saves = 0, saveTime = 0;
const save = store.storage.save.bind(store.storage);
store.storage.save = async (...args) => {
  const start = performance.now(); await save(...args); saveTime += performance.now()-start; saves++;
};
await store.load();
const input = msg('Check the existing worker status once.');
const row = await store.submit(input.sessionKey, 'probe', 'read', 'direct');
let tool, command, reads = 0;
await dispatcherPlugin(() => ({store})).activate({registerTool: t => tool = t, registerCommand: c => command = c});
const status = async args => {
  const text = await tool.execute(args, {sessionKey:input.sessionKey});
  assert.equal(JSON.parse(text).tasks[0].id, row.id);
  reads++;
  return text;
};
const settingsManager = SettingsManager.inMemory();
const resourceLoader = new DefaultResourceLoader({cwd, agentDir:cwd, settingsManager, noExtensions:true, noSkills:true, noPromptTemplates:true, noThemes:true});
await resourceLoader.reload();
const {session} = await createAgentSession({cwd, agentDir:cwd, settingsManager, resourceLoader, modelRuntime:models, model,
  sessionManager: SessionManager.create(cwd, path.join(cwd, 'pi')), tools:[tool.name],
  customTools:[{...tool, label:tool.name, execute:async (_,args) => ({content:[{type:'text',text:await status(args)}],details:{}})}]});
const runtime = new PiRuntime({cwd, sessionsDir:path.join(cwd, 'hayate'), model:`${model.provider}/${model.id}`,
  tools:[tool.name], skillPaths:[], personaSections:async()=>[], approvals:{mode:'off',tools:[]}, pluginTools:()=>[{...tool, execute:status}]});
runtime.modelRuntime = async () => models;
const host = new Harness({runtime, executionStore:store, busyMode:'queue', tickMs:60000});
const channel = new MemoryChannel(); host.addChannel(channel);
const samples = {pi:[],hayate:[]};
try {
  for (let i=0; i<13; i++) for (const key of i%2 ? ['pi','hayate'] : ['hayate','pi']) {
    const before = reads;
    if (i===1 && key==='pi') { saves=0; saveTime=0; }
    faux.setResponses([fauxAssistantMessage(fauxToolCall(tool.name,{action:'status',id:row.id},{id:`call-${key}-${i}`}),{stopReason:'toolUse'}), fauxAssistantMessage('ready')]);
    const start = performance.now();
    if (key==='pi') await session.prompt(input.text);
    else { await host.accept({...input,id:`msg-${i}`}); await host.drained(); }
    const elapsed = performance.now()-start;
    assert.equal(reads,before+1, `${key}: ${channel.texts().at(-1)}`);
    assert.equal(faux.getPendingResponseCount(),0);
    if (key === 'hayate') assert.equal(channel.texts().at(-1), 'ready');
    if (i) samples[key].push(elapsed);
    else console.log('Warm-up:', key, elapsed.toFixed(2), 'ms');
  }
  console.log({engine:engine || 'json',savesPerTurn:saves/12,meanSaveTimePerTurnMs:(saveTime/12).toFixed(2)});
  if (command.help.includes('status [id]')) {
    const before = faux.state.callCount, writes = saves;
    samples.command = [];
    for (let i=0; i<13; i++) {
      const start = performance.now();
      const result = await command.run('status ' + row.id, {sessionKey:input.sessionKey});
      const elapsed = performance.now()-start;
      assert.deepEqual(JSON.parse(result).tasks.map(t => t.id), [row.id]);
      if (i) samples.command.push(elapsed);
    }
    assert.equal(faux.state.callCount, before);
    assert.equal(saves, writes);
  }
  for (const [key, values] of Object.entries(samples)) {
    values.sort((a,b)=>a-b);
    console.log(key, {n:values.length,medianMs:((values[5]+values[6])/2).toFixed(2),p90Ms:values[10].toFixed(2)});
  }
} finally { await host.stop(1000); session.dispose(); await rm(cwd,{recursive:true,force:true}); }
