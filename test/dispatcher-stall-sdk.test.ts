import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { PiRuntime } from '../src/runtime/pi.js';
import { Harness } from '../src/harness.js';
import { ExecutionStore } from '../src/execution.js';
import { DispatcherRuntime } from '../src/dispatcher-runtime.js';
import { CoordinationGuard } from '../src/work-routing.js';
import { dispatchRecoveryPlugin } from '../src/dispatch-recovery-plugin.js';
import { dispatchPlanHistoryPlugin } from '../src/dispatch-plan-history-plugin.js';
import { Dispatcher } from '../src/dispatcher.js';
import type { PluginAPI, PluginTool } from '../src/plugins.js';

test('Pi SDK: a worker paging without head stops inside the turn before another tool can run', { timeout: 30000 }, async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'worker-loop-'));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(async () => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    await rm(cwd, { recursive: true, force: true });
  });
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 1000000 });
  models.registerNativeProvider(faux.provider);
  const model = faux.getModel();
  const store = new ExecutionStore(path.join(cwd, 'ledger.json'));
  await store.load();
  const row = await store.submit('chat', 'request', 'verify', 'direct', 1, { taskId:'turn:original', original:'verify', depth:0 });
  let tool!: PluginTool;
  await dispatchPlanHistoryPlugin(() => dispatcher).activate({ registerTool: value => { tool = value; } } as PluginAPI);
  const offsets: unknown[] = [];
  const runtime = new PiRuntime({ cwd, sessionsDir: path.join(cwd, 'sessions'), model: `${model.provider}/${model.id}`,
    tools: [tool.name], skillPaths: [], personaSections: async () => [], approvals: { mode: 'off', tools: [] },
    pluginTools: () => [{ ...tool, execute: (args, ctx) => { offsets.push(args.charOffset); return tool.execute(args, ctx); } }] });
  Object.assign(runtime, { modelRuntime: async () => models });
  const host = new Harness({ runtime, executionStore: store, busyMode: 'queue', tickMs: 60000 });
  const bridge = new DispatcherRuntime(host, store);
  host.addChannel(bridge.channel);
  const events: string[] = [], errors: unknown[] = [];
  const dispatcher = new Dispatcher(store, bridge.strategy, 1, async event => {
    if (event.requiresAttention || event.type === 'assessment-stalled') events.push(event.type);
  }, error => errors.push(error));
  faux.setResponses([...Array.from({ length: 8 }, (_, i) => fauxAssistantMessage(
    fauxToolCall(tool.name, { id: row.id, charOffset: i * 8000 }, { id: `page-${i}` }), { stopReason: 'toolUse' })), fauxAssistantMessage('incorrect success')]);
  try {
    await dispatcher.start();
    await dispatcher.waitForExecution(row.id);
    await dispatcher.flushEvents();
    const held = store.list('chat')[0]!;
    assert.equal(held.diagnosticCode, 'worker-stalled', String(errors));
    assert.equal(held.status, 'blocked');
    assert.equal(held.stalledTool, tool.name);
    assert.deepEqual(events, ['status','assessment-stalled']);
    assert.deepEqual(offsets, [0, 8000, 16000, 24000]);
    let recovery!: PluginTool;
    await dispatchRecoveryPlugin(() => dispatcher, key => runtime.retainedSessionHistory(key))
      .activate({ registerTool: value => { recovery = value; } } as PluginAPI);
    const guard = new CoordinationGuard();
    const inspect = async (sessionKey: string) => {
      const args = {action:'evidence', id:row.id};
      guard.guard({source:'channel', sessionKey, text:'What happened?', id:'later', operatorSurface:true}, recovery.name, args, false);
      return JSON.parse(await recovery.execute(args, {sessionKey}) as string);
    };
    await assert.rejects(inspect('another-chat'), /unavailable/);
    const evidence = await inspect('chat');
    assert.equal(evidence.unresolvedToolCalls, 0);
    assert.equal(evidence.continuationEvidenceComplete, true);
    // Continue the same execution with reconciled evidence, not a resubmission.
    const args = { action:'continue', id:row.id, requestId:'fix-query', fingerprint:evidence.fingerprint,
      evidence:'All four history reads failed before effects. Stop paging and report the missing head.' };
    guard.guard({source:'channel', sessionKey:'chat', text:'Correct the worker', id:'follow-up', operatorSurface:true}, recovery.name, args, false);
    faux.setResponses([fauxAssistantMessage('Missing head; nothing to page.')]);
    await recovery.execute(args, {sessionKey:'chat'});
    await dispatcher.waitForExecution(row.id);
    const [done] = store.list('chat');
    assert.equal(done.id, row.id);
    assert.equal(done.status, 'completed', String(errors));
    assert.equal(done.result, 'Missing head; nothing to page.');
    assert.equal(offsets.length, 4);
  } finally { await dispatcher.stop(); await host.stop(1000); }
});
