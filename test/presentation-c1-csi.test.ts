import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainText, renderEntry } from '../src/channels/presentation.js';

const cases: [string, string, string][] = [
  ['plain unicode', 'Hello 明 😀\nnext\tcolumn', 'Hello 明 😀\nnext\tcolumn'],
  ['ESC color', '\x1b[31mred\x1b[0m', 'red'],
  ['C1 color', '\x9b31mred\x9b0m', 'red'],
  ['C1 erase', 'before\x9b2Jafter', 'beforeafter'],
  ['C1 cursor', '\x9b12;4Hlabel', 'label'],
  ['C1 private mode', 'a\x9b?25lb\x9b?25hc', 'abc'],
  ['C1 intermediate', 'a\x9b1 qb', 'ab'],
  ['mixed introducers', '\x9b32mgreen\x1b[0m', 'green'],
  ['ordinary bracket text', '[31m literal', '[31m literal'],
  ['OSC label unchanged', '\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\', 'link'],
];
for (const [name, input, expected] of cases) {
  test(name, () => assert.equal(plainText(input), expected));
}
test('renderEntry uses complete C1 sanitation in actual presentation path', () => {
  assert.equal(renderEntry({kind: 'assistant', text: '\x9b31mfirst\x9b0m\nsecond'}, false), '│ first\n│ second');
});
