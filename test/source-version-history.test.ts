import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceVersion } from '../src/source-version.js';
const head = 'a'.repeat(40), older = 'b'.repeat(40);
const history = Array.from({ length: 1000 }, (_, i) => i.toString(16).padStart(40, '0')).join('\n');
test('current release wins without dependence on history contents or length', () => {
  for (const h of ['', history, `${older}\n${history}`, 'malformed history']) {
    assert.equal(sourceVersion(head, `${head} refs/tags/v1.2.3\n${older} refs/tags/v99.0.0`, h), '1.2.3');
  }
});
test('annotated current release and multiple current releases retain precedence', () => {
  assert.equal(sourceVersion(head, `${older} refs/tags/v2.0.0\n${head} refs/tags/v2.0.0^{}\n${head} refs/tags/v1.0.0`, history), '2.0.0');
});
test('untagged revision still traverses valid history in order and uses package fallback', () => {
  assert.equal(sourceVersion(head, `${older} refs/tags/v2.0.0`, `bad\n${older}\n${history}`), `2.0.0+dev.${head.slice(0, 12)}`);
  assert.equal(sourceVersion(head, '', history, '7.0.0'), `7.0.0+git.${head.slice(0, 12)}`);
  assert.throws(() => sourceVersion('bad', '', history), /Invalid source revision/);
});
