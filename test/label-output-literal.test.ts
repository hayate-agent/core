import test from 'node:test';
import assert from 'node:assert/strict';
import { labelOutput } from '../src/hashtags.js';

test('canonical label output preserves plain text and envelope handling', () => {
  const cases: Array<[string, string]> = [
    ['', ''], ['hello', '#a #z · hello'], ['😀 result', '#a #z · 😀 result'],
    [' leading', '#a #z ·  leading'], ['\n#old · body', '#a #z · \n#old · body'],
    ['#old · body', '#a #z · body'], ['#old #other · \nbody', '#a #z · body'],
    ['#old body', '#a #z · #old body'], ['# · body', '#a #z · # · body'],
    ['#old\t·\tbody', '#a #z · body'], ['plain #old · text', '#a #z · plain #old · text'],
  ];
  for (const [input, expected] of cases) assert.equal(labelOutput(input, ['z','a','z']), expected);
  for (const [input] of cases) {
    assert.equal(labelOutput(input), input);
    assert.equal(labelOutput(input, []), input);
  }
});
