import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeMetrics, type WorkerMetrics } from '../src/benchmark/metrics.js';

const fixtures: [string, number[], number][] = [
  ['positive maximum', [Number.MAX_VALUE, Number.MAX_VALUE], Number.MAX_VALUE],
  ['negative maximum', [-Number.MAX_VALUE, -Number.MAX_VALUE], -Number.MAX_VALUE],
  ['unequal positive extremes', [1e308, 1.6e308], 1.3e308],
  ['unequal negative extremes', [-1.6e308, -1e308], -1.3e308],
  ['ordinary', [2, 4], 3],
  ['subnormal', [Number.MIN_VALUE, Number.MIN_VALUE], Number.MIN_VALUE],
  ['opposite extremes', [-Number.MAX_VALUE, Number.MAX_VALUE], 0],
  ['odd', [1, 5, 9], 5],
  ['infinite', [Infinity, Infinity], Infinity],
  ['mixed infinities', [-Infinity, Infinity], NaN],
];
for (const [name, values, expected] of fixtures) {
  test(`public metric medians: ${name}`, () => {
    const runs: WorkerMetrics[] = values.map(value => ({ model: '', thinkingLevel: '', assistantTurns: 0, inputTokens: 0, outputTokens: value, reasoningChars: 0, toolCalls: 0, durationMs: value }));
    const before = structuredClone(runs);
    const result = summarizeMetrics(runs);
    assert.equal(result.durationMs.median, expected);
    assert.equal(result.outputTokensMedian, expected);
    assert.deepEqual(runs, before);
  });
}
