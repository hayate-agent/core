import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RouteTrace, trace } from '../src/benchmark/route-trace.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';
const prices = new Map([['p/m', { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 3, fixed: 0.1 }]]);
const counts = { input: 1e6, output: 1e6, cacheRead: 2e6, cacheWrite: 1e6 };
for (const mode of ['inline', 'single', 'parallel'])
  test('isolated trace: ' + mode, async () => {
    let now = 0;
    const metrics = new RouteTrace(() => now);
    await metrics.run(async () => {
      const call = () => {
        const done = trace()!.request('p/m');
        done(counts);
        done(counts);
      };
      trace()!.mark('ingress', '/private/secret');
      call();
      now = 4;
      if (mode !== 'inline') {
        trace()!.mark('accepted');
        now = 6;
        trace()!.mark('tool-start');
        call();
        now++;
        trace()!.mark('tool-end');
        if (mode === 'parallel') {
          await Promise.all([
            Promise.resolve().then(() => {
              now = 10;
              call();
            }),
            Promise.resolve().then(() => {
              now = 13;
              trace()!.mark('correction');
              call();
            }),
          ]);
        }
        trace()!.mark('assessment');
        call();
        now++;
        trace()!.mark('assessment-end');
      }
      now += 2;
      trace()!.mark('delivery');
    });
    const result = metrics.report(prices),
      n = mode === 'inline' ? 1 : mode === 'single' ? 3 : 5;
    assert.equal(result.requests, n);
    assert.equal(result.tokens.output, n * 1e6);
    assert.ok(Math.abs(result.usd! - 7.1 * n) < 1e-8);
    assert.equal(result.phaseMs.tools, mode === 'inline' ? 0 : 1);
    assert.equal(result.phaseMs.assessment, mode === 'inline' ? 0 : 1);
    assert.equal(result.elapsedMs, mode === 'inline' ? 6 : mode === 'single' ? 10 : 16);
    assert.equal(result.firstToolMs, mode === 'inline' ? null : 2);
    assert.equal(metrics.report().usd, null);
    assert.ok(!JSON.stringify(result).includes('private'));
    assert.equal(trace(), undefined);
    metrics.request('p/m');
    assert.equal(metrics.report(prices).usd, null);
    assert.equal(metrics.report().missingReceipts, 1);
  });
test('overlapping requests count both receipts but elapsed time follows the critical path', () => {
  let now = 0;
  const metrics = new RouteTrace(() => now);
  metrics.mark('ingress');
  const a = metrics.request('p/m');
  now = 2;
  const b = metrics.request('p/m');
  now = 7;
  b(counts);
  now = 9;
  a(counts);
  metrics.mark('delivery');
  const result = metrics.report(prices);
  assert.equal(result.elapsedMs, 9);
  assert.equal(result.requestMs, 14);
  assert.equal(result.requests, 2);
  assert.equal(result.usd, 14.2);
  const broken = new RouteTrace(() => {
    throw Error('offline');
  });
  broken.mark('turn');
  assert.equal(broken.report(prices).usd, null);
});
test('real harness path: disabled, enabled and failing observers never change prompts or replies', async () => {
  const run = async () => {
    const runtime = new FakeRuntime();
    const h = new Harness({ runtime });
    const channel = new MemoryChannel();
    h.addChannel(channel);
    try {
      await h.accept({ ...msg('private message'), id: 'private-id' });
      await h.drained();
      return [...runtime.sessions.values()].map((s) => s.prompts.length);
    } finally {
      await h.stop(0);
    }
  };
  const base = await run(),
    metric = new RouteTrace();
  assert.deepEqual(await metric.run(run), base);
  assert.notEqual(metric.report().phaseMs.prompt, null);
  assert.ok(metric.report().events.some((e) => e.phase === 'delivery'));
  assert.ok(!JSON.stringify(metric.report()).includes('private'));
  let ok = true;
  const bad = new RouteTrace(() => {
    if (!ok) throw Error('clock');
    return 0;
  });
  ok = false;
  assert.deepEqual(await bad.run(run), base);
});
