import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderBenchmarkReport, summarizeRecord } from '../src/benchmark/report.js';
import type { BenchmarkRunRecord } from '../src/benchmark/runner.js';

function record(models: string[]): BenchmarkRunRecord {
  return { id: 'models', suite: 'comparison', fingerprint: 'fp', epoch: { revision: 'r', modelsFingerprint: 'm', settingsFingerprint: 's' }, startedAt: 0, finishedAt: 1,
    outcomes: models.map((model, i) => ({ caseId: 'case', repeat: 1, taskId: `t${i}`, requestId: `r${i}`, pin: { model, thinking: 'medium' }, status: 'completed', wallMs: 100 + i, workspace: '/tmp/w', attempts: [], fixed: [], tampered: [], extra: [], pinMatches: true, verified: true })) };
}
for (const models of [['provider/alpha', 'provider/beta'], ['provider/a|b', 'provider/a\\b'], ['provider/<alpha>', 'provider/beta']]) {
  test(`report identifies same-level models ${JSON.stringify(models)}`, () => {
    const input = record(models);
    const before = summarizeRecord(input);
    const text = renderBenchmarkReport([input]);
    const rows = text.split('\n').filter(line => line.startsWith('| ') && line.includes('medium'));
    assert.equal(rows.length, 2);
    for (const model of models) {
      const escaped = model.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\\/g, '&#92;').replace(/\|/g, '&#124;').replace(/[\r\n]/g, ' ');
      assert.equal(rows.filter(row => row.includes(`| ${escaped} | medium`)).length, 1);
    }
    for (const row of rows) assert.equal(row.split('|').length, 13);
    assert.deepEqual(summarizeRecord(input), before);
  });
}
