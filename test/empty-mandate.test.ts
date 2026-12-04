import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { losslessMandate } from '../src/completion-budget.js';

for (const minimum of ['0', '-1', 'NaN']) {
  for (const text of ['', '\n', '\n\n']) {
    test(`empty lines terminate with minimum ${minimum}, length ${text.length}`, () => {
      const source = `import { losslessMandate } from './src/completion-budget.ts'; process.stdout.write(JSON.stringify(losslessMandate(${JSON.stringify(text)}, ${minimum})));`;
      const result = spawnSync(process.execPath, ['--max-old-space-size=64', '--import', 'tsx', '--input-type=module', '-e', source], { cwd: process.cwd(), timeout: 5000, encoding: 'utf8', maxBuffer: 32768 });
      assert.equal(result.status, 0, `child status=${result.status}, signal=${result.signal}, error=${result.error?.message}`);
      assert.equal(JSON.parse(result.stdout), text);
    });
  }
}

test('nonempty repeats and default empty lines retain behavior', () => {
  for (const minimum of [0, -1, NaN, 1]) {
    assert.equal(losslessMandate('abc\nabc', minimum), '[mandate-line-1]abc\n[exact repeat of the earlier line mandate-line-1]');
  }
  assert.equal(losslessMandate('\n\n'), '\n\n');
});
