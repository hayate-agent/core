import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

// Extract the actual vendored artifact under node_modules so its peer dependencies resolve.
test('vendored SDK preserves queued message identity and removes only the selected handle', async t => {
  const dir = await mkdtemp(path.resolve('node_modules/.queue-identity-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('tar', ['-xzf', 'third_party/pi-queue/earendil-works-pi-agent-core-1.10.0.tgz', '-C', dir]);
  const { Agent } = await import(pathToFileURL(path.join(dir, 'package/dist/agent.js')).href);
  for (const mode of ['steer', 'followUp']) {
    await t.test(mode, async () => {
      let calls = 0;
      const model = { id: 'offline', provider: 'offline', api: 'openai-completions', input: ['text'], contextWindow: 10000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      const streamFn = () => {
        calls++;
        const stream = createAssistantMessageEventStream();
        const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1, content: [{ type: 'text', text: 'offline' }], stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
        return stream;
      };
      const agent = new Agent({ initialState: { model }, streamFn });
      const first = { role: 'user', content: [{ type: 'text', text: 'same' }], timestamp: 1 };
      const removed = structuredClone(first), last = structuredClone(first);
      assert.deepEqual(first, removed); assert.deepEqual(removed, last);
      const h1 = agent[mode](first), h2 = agent[mode](removed), h3 = agent[mode](last);
      assert.notStrictEqual(h1, h2); assert.notStrictEqual(h2, h3);
      assert.equal(agent.removeQueuedMessage(h2), true);
      assert.equal(agent.removeQueuedMessage(h2), false);
      assert.equal(agent.removeQueuedMessage({}), false);
      const starts = [];
      agent.subscribe(e => { if (e.type === 'message_start' && e.message.role === 'user') starts.push(e.message); });
      await agent.prompt('initial offline prompt');
      assert.equal(starts.length, 3);
      assert.strictEqual(starts[1], first);
      assert.strictEqual(starts[2], last);
      assert(!starts.includes(removed));
      assert.equal(agent.removeQueuedMessage(h1), false);
      assert.equal(agent.removeQueuedMessage(h3), false);
      assert(calls > 0);
    });
  }
});
