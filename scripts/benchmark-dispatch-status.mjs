// node --import tsx scripts/benchmark-dispatch-status.mjs
// Optional argument: path to the ledger connector module used in production.
// --persist: include synthetic retained history + durable inbox/outbox, no live data.
// --journal: include the inbox/outbox and Task Book in connector transactions.
// Same SDK, scripted offline model, disk sessions and status tool; no provider/network latency.
// --tree: run the production tracked-byte progress check in the current Git workspace.
import { workingTreeEvidence } from '../src/repetition-budget.ts';
import { StateStore } from '../src/state.ts';
import { enrollTask } from '../src/task-lifecycle.ts';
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

// --live=provider/model explicitly opts into real, potentially billable calls.
// Only synthetic prompts; resolve the model before isolating both session homes.
const live = process.argv.slice(2).find(arg => arg.startsWith('--live='))?.slice(7);
const rounds = live ? 4 : 12;
const catalog = live && await ModelRuntime.create({refreshOnCreate:false});
const cwd = await mkdtemp(path.join(os.tmpdir(), 'dispatch-status-'));
process.env.PI_CODING_AGENT_DIR = cwd;
process.env.PI_OFFLINE = '1';
const models = catalog || await ModelRuntime.create({credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false});
const faux = fauxProvider({tokensPerSecond: 1000000});
if (!live) models.registerNativeProvider(faux.provider);
const model = live ? models.getModel(live.split('/')[0],live.slice(live.indexOf('/')+1)) : faux.getModel();
assert.ok(model, 'Benchmark model unavailable');
const persist = process.argv.includes('--persist');
const engineArg = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const engine = engineArg && path.resolve(engineArg);
const journal = process.argv.includes('--journal');
if (journal) assert.ok(persist && engine, '--journal requires --persist and a connector');
const stateFile = path.join(cwd, 'state.json');
const store = new ExecutionStore(path.join(cwd, 'ledger.json'), {journalStateFile:journal ? stateFile : undefined,storage:await resolveLedgerStorage({engine},cwd), reclaimTaskBookPages:true});
let saves = 0, saveTime = 0;
const publication = journal ? 'publish' : 'save';
const save = store.storage[publication].bind(store.storage);
store.storage[publication] = async (...args) => {
  const start = performance.now(); await save(...args); saveTime += performance.now()-start; saves++;
};
await store.load();
const input = msg('Check the existing worker status once.');
const row = await store.submit(input.sessionKey, 'probe', 'read', 'direct');
const state = new StateStore(stateFile);
const capture = snapshot => journal ? store.captureHost(snapshot) : state.capture(snapshot);
const history = [];
if (persist) {
  if (journal) store.takeJournalState(); else await state.load();
  // Approximate working set: 500 sessions, 210 retained executions, 640 orders.
  for (let i=0; i<500; i++) history.push({key:'mem:old'+i, tasks:[{id:'old'+i,state:'stopped',original:'x'.repeat(30000),depth:1}]});
  await capture(() => ({version:1,paused:false,busyMode:'queue',sessions:history,seen:[]}));
  await store.mutate(draft => {
    const book = draft.taskBook = {tasks:[],bindings:[]};
    for (let i=0; i<640; i++) enrollTask(book, {sessionKey:'mem:old'+i,taskId:'task'+i}, 'order '+i+' '+ 'y'.repeat(6000), 'order'+i, 'operator', 1000+i);
    for (let i=0; i<210; i++) draft.executions.push({...row, id:crypto.randomUUID(),parent:'mem:old'+i, requestId:'old'+i,
      status:'blocked',input:'z'.repeat(36000),dependency:{taskId:'task'+i,original:'d'.repeat(6000),depth:1}});
  });
}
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
  sessionManager: SessionManager.create(cwd, path.join(cwd, 'pi')), thinkingLevel:'off', tools:live ? [] : [tool.name], noTools:live ? 'all' : undefined,
  customTools:live ? [] : [{...tool, label:tool.name, execute:async (_,args) => ({content:[{type:'text',text:await status(args)}],details:{}})}]});
const runtime = new PiRuntime({cwd, sessionsDir:path.join(cwd, 'hayate'), model:`${model.provider}/${model.id}`,
  thinking:'off', tools:live ? [] : [tool.name], skillPaths:[], personaSections:async()=>[], approvals:{mode:'off',tools:[]}, pluginTools:()=>live ? [] : [{...tool, execute:status}]});
runtime.modelRuntime = async () => models;
const tree = process.argv.includes('--tree');
// --chat: match the CLI's explicit chat-job policy, including operator sequence persistence.
const chat = process.argv.includes('--chat');
if (chat) input.operatorSurface = true;
const host = new Harness({runtime, executionStore:store, taskLifecycle:chat ? {enabled:true,explicitChatJobs:true} : undefined, busyMode:'queue', tickMs:60000,
  progressEvidence: tree ? async () => {
    const start = performance.now();
    const digest = await workingTreeEvidence(process.cwd());
    if (digest) profile.tree = (profile.tree ?? 0) + performance.now() - start;
    return digest;
  } : undefined});
const channel = new MemoryChannel(); host.addChannel(channel);
const profile = {};
for (const [object, method] of [[store,'commit'],[store.dependencies,'stage'],[state,'capture'],[state.shards,'stage'],[state.shards,'retire'],[store.storage,publication],[store.taskBooks,'verifyCommitted']]) {
  const original = object[method].bind(object);
  const name = object.constructor.name + '.' + method;
  object[method] = async (...args) => {
    const start = performance.now();
    try { return await original(...args); }
    finally { profile[name] = (profile[name] ?? 0) + performance.now() - start; }
  };
}
const snapshot = () => ({version:1,paused:host.paused,busyMode:host.busyMode,
  sessions:[...history,...host.snapshotSessions(false)],pending:host.pendingInputs(),outbox:host.outboxEntries(),seen:host.seenIds()});
if (persist) host.onStateChange = () => capture(snapshot);
if (journal) host.onChatAdmission = chat => store.captureHost(snapshot, chat);
const samples = {pi:[],hayate:[],delivery:[]};
const send = channel.send.bind(channel);
let delivered;
channel.send = async (...args) => { await send(...args); delivered = performance.now(); };
try {
  for (let i=0; i<=rounds; i++) for (const key of i%2 ? ['pi','hayate'] : ['hayate','pi']) {
    const before = reads;
    if (i===1 && key==='pi') { saves=0; saveTime=0; for (const name in profile) profile[name]=0; }
    if (live) input.text = 'Reply exactly with this one string, no punctuation or explanation: RIVER' + i;
    else faux.setResponses([fauxAssistantMessage(fauxToolCall(tool.name,{action:'status',id:row.id},{id:`call-${key}-${i}`}),{stopReason:'toolUse'}), fauxAssistantMessage('ready')]);
    const start = performance.now();
    if (key==='pi') await session.prompt(input.text);
    else {
      delivered = undefined;
      await host.accept({...input,id:`msg-${i}`}); await host.drained();
      assert.ok(delivered >= start, 'No answer delivered');
      if (i) samples.delivery.push(delivered-start);
    }
    const elapsed = performance.now()-start;
    if (live) {
      const answer = key === 'pi' ? session.getLastAssistantText() : channel.texts().at(-1);
      assert.ok(answer?.trim() === 'RIVER' + i, key + ': incorrect answer or provider error');
      console.log(key, i, elapsed.toFixed(1), 'ms');
    } else assert.equal(reads,before+1, `${key}: ${channel.texts().at(-1)}`);
    assert.equal(faux.getPendingResponseCount(),0);
    if (!live && key === 'hayate') assert.equal(channel.texts().at(-1), 'ready');
    if (i) samples[key].push(elapsed);
    else console.log('Warm-up:', key, elapsed.toFixed(2), 'ms');
  }
  if (tree) assert.ok(profile.tree, 'No tracked tree evidence');
  console.log({engine:engine || 'json',persist,live,tree,chat,journal,publicationScope:journal?'host':'ledger-only',savesPerTurn:saves/rounds,meanSaveTimePerTurnMs:(saveTime/rounds).toFixed(2), inclusiveMs:Object.fromEntries(Object.entries(profile).map(([k,v])=>[k,(v/rounds).toFixed(2)]))});
  if (command.help.includes('status [id]')) {
    const before = faux.state.callCount, writes = saves;
    samples.command = [];
    for (let i=0; i<=rounds; i++) {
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
    console.log(key, {n:values.length,medianMs:((values[rounds/2-1]+values[rounds/2])/2).toFixed(2),p90Ms:values[Math.ceil(rounds*.9)-1].toFixed(2)});
  }
} finally { await host.stop(1000); session.dispose(); await rm(cwd,{recursive:true,force:true}); }
