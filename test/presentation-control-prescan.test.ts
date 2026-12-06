import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainText, renderEntry } from '../src/channels/presentation.js';

// The prior sanitizer is the differential oracle for the admission-only fastpath.
function prior(text: string): string {
  return text.replace(/(?:\x1b\]|\x9d)[^\x07\x9c]*?(?:\x07|\x1b\\|\x9c)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

test('control-prescan preserves all byte-valued characters and control fragments', () => {
  for (let code = 0; code < 256; code++) {
    for (const text of [`a${String.fromCharCode(code)}b`, `${String.fromCharCode(code)}[31mred`]) {
      assert.equal(plainText(text), prior(text));
    }
  }
});
test('ordinary Unicode, newlines and tabs retain exact public rendering', () => {
  const text = '明 😀 café e\u0301\tcolumn\n[31m literal';
  assert.equal(plainText(text), text);
  assert.equal(renderEntry({kind: 'assistant', text}, false), '│ 明 😀 café e\u0301\tcolumn\n│ [31m literal');
  assert.equal(renderEntry({kind: 'user', text: 'one\ntwo'}, true), '\x1b[36m❯\x1b[0m \x1b[36mone\x1b[0m\n\x1b[36m \x1b[0m \x1b[36mtwo\x1b[0m');
});
test('mixed Unicode and controls remain identical to previous sanitizer', () => {
  let seed = 17;
  for (let n = 0; n < 1000; n++) {
    let text = '明 😀';
    for (let j = 0; j < 90; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += String.fromCharCode(seed % 512);
    }
    assert.equal(plainText(text), prior(text));
  }
});
