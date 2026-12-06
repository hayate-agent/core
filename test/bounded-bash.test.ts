import assert from 'node:assert/strict';
import test from 'node:test';
import { createBoundedBashTool, DEFAULT_BASH_TIMEOUT_SECONDS } from '../src/runtime/bounded-bash.js';

test('native shell gets a finite default deadline; explicit long budgets and cancellation survive', async () => {
  const observed: Array<{ timeout?: number; signal?: AbortSignal }> = [];
  const tool = createBoundedBashTool(process.cwd(), { operations: { exec: async (_command, _cwd, options) => {
    observed.push({ timeout: options.timeout, signal: options.signal });
    options.onData(Buffer.from('done\n')); return { exitCode: 0 };
  } } });
  const signal = new AbortController().signal;
  assert.match(tool.description, /not a hard 120-second cap/);
  assert.match(tool.parameters.properties.timeout.description!, /BEFORE.*1800/);
  for (const timeout of [undefined, 600, 1800]) await tool.execute('test', { command: 'fixture', ...(timeout ? { timeout } : {}) }, signal);
  assert.deepEqual(observed.map(item => item.timeout), [DEFAULT_BASH_TIMEOUT_SECONDS, 600, 1800]);
  assert.ok(observed.every(item => item.signal instanceof AbortSignal && !item.signal.aborted));
});

test('actual SDK shell timeout returns failure promptly without replaying the command', async () => {
  const tool = createBoundedBashTool(process.cwd());
  const started = Date.now();
  await assert.rejects(tool.execute('timeout', { command: 'sleep 10', timeout: 0.1 }), /timed out/);
  assert.ok(Date.now() - started < 5000);
});
