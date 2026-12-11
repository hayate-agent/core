import test from 'node:test';
import assert from 'node:assert/strict';
import { repetitions, type RepetitionBudget } from '../src/repetition-budget.js';

for (const policy of [undefined, 2] as const) {
  for (const [label, evidence] of [
    ['all holes', new Array<string>(2)],
    ['leading hole', [, 'tool:receipt'] as string[]],
    ['trailing hole', Object.assign(new Array<string>(2), { 0: 'tree:known' })],
  ] as const) {
    test(`reject sparse evidence: ${label}, policy ${policy}`, () => {
      const repetition: RepetitionBudget = { version: 1, repetitions: 0, attempts: 1, evidence, progressPolicy: policy };
      assert.equal(repetitions({ depth: 0, repetition }), 20);
    });
  }
}
for (const [label, repetition, expected] of [
  ['dense v2', {version: 1, repetitions: 3, attempts: 4, evidence: ['tree:known'], progressPolicy: 2}, 3],
  ['legacy receipts', {version: 1, repetitions: 0, attempts: 2, evidence: ['tool:a', 'tool:b']}, 2],
  ['empty dense', {version: 1, repetitions: 0, attempts: 0, evidence: []}, 0],
  ['invalid dense', {version: 1, repetitions: 0, attempts: 1, evidence: [null]}, 20],
] as const) {
  test(label, () => assert.equal(repetitions({depth: 0, repetition: repetition as unknown as RepetitionBudget}), expected));
}
