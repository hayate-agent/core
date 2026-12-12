import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PiRuntime } from '../src/runtime/pi.js';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

// Regression: with localModels configured, plugin_dispatch/plugin_review were
// deferred behind tool_search. Local Main models never searched for them, so an
// enabled dispatcher and configured reviewer were silently never used.
test('local Main sees delegation tools eagerly; dispatcher workers never receive them', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'local-delegation-tools-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const models = await ModelRuntime.create();
  models.registerProvider('local-fixture', { api: 'openai-completions', baseUrl: 'https://offline.invalid', apiKey: 'offline',
    models: [{ id: 'model', name: 'Fixture', api: 'openai-completions', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 131072, maxTokens: 8192 }] } as any);
  const tool = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => 'no effects' });
  const pluginTools = () => ['plugin_dispatch', 'plugin_review', 'plugin_other'].map(tool);
  const runtime = new PiRuntime({ cwd: home, sessionsDir: path.join(home, 'sessions'), skillPaths: [], model: 'local-fixture/model', personaSections: async () => [], pluginTools,
    contextBudgets: () => ({ mainContextTokens: 131072, workerContextTokens: 131072, localModels: ['local-fixture/model'] }), approvals: { mode: 'off' as const, tools: [] } } as any);
  (runtime as any).modelRuntime = async () => models;

  const main: any = await runtime.open('matrix:main');
  try {
    const active = main.session.getActiveToolNames();
    assert.ok(active.includes('plugin_dispatch'), 'Main must see plugin_dispatch without discovery');
    assert.ok(active.includes('plugin_review'), 'Main must see plugin_review without discovery');
    assert.ok(!active.includes('plugin_other'), 'other plugin tools stay deferred');
    assert.ok(active.includes('tool_search'));
  } finally { await main.dispose(); }

  const worker: any = await runtime.open('dispatch:fixture-worker');
  try {
    const active = worker.session.getActiveToolNames();
    assert.ok(!active.includes('plugin_dispatch'), 'workers must not delegate');
    assert.ok(!active.includes('plugin_review'), 'workers do not get the review entry point eagerly');
  } finally { await worker.dispose(); }
});
