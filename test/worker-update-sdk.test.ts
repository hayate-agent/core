import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { PiRuntime } from '../src/runtime/pi.js';
import { DispatcherRuntime } from '../src/dispatcher-runtime.js';

test('Pi SDK: an update reaches the working worker before its next tool and the same turn finishes the step', { timeout: 30000 }, async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'worker-update-'));
  const prior = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(async () => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    await rm(cwd, { recursive: true, force: true });
  });
  const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 1000000 }); models.registerNativeProvider(faux.provider);
  const model = faux.getModel(), key = 'dispatch:x:t', ran: string[] = [], refused: string[] = [], seen: string[] = [];
  const task: any = { id: 'x', token: 't', status: 'running', parent: 'chat', dependency: { taskId: 'o' }, plannedRoute: {}, decisions: [] };
  const sessions = new Map<string, any>();
  const bridge = new DispatcherRuntime({ sessions } as never, { list: () => [task], executionTaskAllowed: () => true } as never);
  bridge.planAllowed = () => true;
  const probe = { name: 'plugin_probe', description: 'Probe', parameters: { type: 'object', properties: { step: { type: 'string' } } },
    execute: async (args: any) => { ran.push(args.step); if (args.step === 'one') task.decisions.push({ requestId: 'u', text: 'Skip the deployment', state: 'pending', revision: 1 }); return 'ok'; } };
  const runtime = new PiRuntime({ cwd, sessionsDir: path.join(cwd, 'sessions'), model: `${model.provider}/${model.id}`, tools: [probe.name], skillPaths: [],
    personaSections: async () => [], approvals: { mode: 'off', tools: [] }, pluginTools: () => [probe as never],
    toolGuard: async (_key: string, tool: string, input: any) => {
      try { bridge.guardTool(key, tool, input); } catch (error) { refused.push(input.step); throw error; }
    } } as never);
  Object.assign(runtime, { modelRuntime: async () => models });
  const session = await runtime.open(key); sessions.set(key, { session });
  const call = (...steps: string[]) => fauxAssistantMessage(steps.map(step => fauxToolCall(probe.name, { step }, { id: 'c-' + step })), { stopReason: 'toolUse' });
  const next = (message: any) => (context: any) => { seen.push(JSON.stringify(context.messages)); return message; };
  faux.setResponses([next(call('one')), next(call('deploy', 'deploy-too')), next(call('two')), next(fauxAssistantMessage('done without deployment'))]);
  try {
    const reply = await session.prompt('Do the step', { onEvent: event => bridge.channel.turnEvent!({ channel: 'dispatch', target: 'x:t' }, event, { sessionKey: key } as never) });
    assert.equal(reply, 'done without deployment');
    assert.deepEqual(refused, ['deploy', 'deploy-too'], 'both calls of the answer that did not know the update');
    assert.deepEqual(ran, ['one', 'two']);
    assert.ok(!seen[1]!.includes('Skip the deployment')); assert.ok(seen[2]!.includes('Skip the deployment'), 'read before the next decision');
  } finally { await session.dispose(); }
});
