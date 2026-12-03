import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBenchmarkSuite } from '../src/benchmark/suite.js';

test('large fixture membership preserves order and rejects undeclared paths', () => {
  const fixtures = Array.from({ length: 3000 }, (_, i) => ({ path: `f${i}.js`, contents: String(i) }));
  const item = { id: 'large', task: 'Fix fixture', model: 'homelab/qwen3.8-27b-coder', thinking: 'xhigh', fixtures, deliverables: fixtures.map(f => f.path).reverse(), referenceSolution: [...fixtures].reverse() };
  const input = { name: 'membership', cases: [item] };
  const parsed = parseBenchmarkSuite(input).cases[0];
  assert.deepEqual(parsed.fixtures, fixtures);
  assert.deepEqual(parsed.deliverables, item.deliverables);
  assert.deepEqual(parsed.referenceSolution, item.referenceSolution);
  assert.throws(() => parseBenchmarkSuite({ ...input, cases: [{ ...item, fixtures: [...fixtures, fixtures[0]] }] }), /Duplicate benchmark fixture/);
  assert.throws(() => parseBenchmarkSuite({ ...input, cases: [{ ...item, deliverables: [...item.deliverables, 'absent.js'] }] }), /is not a fixture/);
  assert.throws(() => parseBenchmarkSuite({ ...input, cases: [{ ...item, referenceSolution: [...fixtures, { path: 'absent.js', contents: '' }] }] }), /is not a fixture/);
});
