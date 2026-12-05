import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHashtags } from '../src/hashtags.js';

test('marker-free prose and Markdown return empty independent results', () => {
  for (const text of ['', 'ordinary prose', '```ts\nconst n=1;\n```', '<source>\nuntrusted text\n</source>', '> quote\r\n\tindented', '😀 plain \ud800']) {
    const first = parseHashtags(text);
    assert.deepEqual(first, []);
    assert.notEqual(first, parseHashtags(text));
  }
});
test('literal markers still follow Markdown selection rules', () => {
  assert.deepEqual(parseHashtags('#Visible #visible #two-three.'), ['two-three', 'visible']);
  assert.deepEqual(parseHashtags('```\n#hidden\n```\n#visible'), ['visible']);
  assert.deepEqual(parseHashtags('<source>\n#hidden\n</source>\n#visible'), ['visible']);
  assert.deepEqual(parseHashtags('`#inline` "#quoted" [#linked](url) #visible'), ['visible']);
  assert.deepEqual(parseHashtags('before#invalid &#35;tag ＃fullwidth'), []);
});
