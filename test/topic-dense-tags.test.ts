import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedTopicInput } from '../src/topic-labels.js';

const fixtures: [string, string[], boolean][] = [
  ['dense empty', [], true],
  ['dense valid', ['alpha', 'beta-2'], true],
  ['leading hole', [, 'alpha'] as string[], false],
  ['middle hole', ['alpha', , 'beta'] as string[], false],
  ['trailing hole', new Array<string>(2), false],
  ['explicit undefined', [undefined] as unknown as string[], false],
];
for (const [label, tags, accepted] of fixtures) {
  test(`boundedTopicInput ${label}`, () => {
    const before = Object.getOwnPropertyDescriptors(tags);
    const output = boundedTopicInput('hello', [{ id: 'one', text: 'context', tags }], []);
    assert.equal(output.candidates.length, accepted ? 1 : 0);
    if (accepted) assert.deepEqual(output.candidates[0], { id: 'one', text: 'context', tags });
    assert.deepEqual(Object.getOwnPropertyDescriptors(tags), before);
    assert.ok(!JSON.stringify(output).includes('null'));
  });
}
