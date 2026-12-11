import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceVersion } from '../src/source-version.js';
const revision = 'a'.repeat(40);
const tags = (versions: string[]) => versions.map(v => `${revision} refs/tags/v${v}`).join('\n');
test('selects highest of many aliases independent of input order', () => {
  const versions = Array.from({length: 32}, (_, i) => `${i}.0.0`);
  for (let i=0;i<32;i++) {
    const rotated = [...versions.slice(i), ...versions.slice(0,i)];
    assert.equal(sourceVersion(revision, tags(rotated), ''), '31.0.0');
  }
});
test('keeps stable first alias for equal normalized decimal components', () => {
  assert.equal(sourceVersion(revision, tags(['0002.00.0','2.0.0','1.999.999']), ''), '0002.00.0');
  assert.equal(sourceVersion(revision, tags(['2.0.0','0002.00.0']), ''), '2.0.0');
});
test('compares all decimal components beyond number precision', () => {
  for (const prefix of ['', '1.', '1.2.']) {
    const suffix = prefix === '' ? '.0.0' : prefix === '1.' ? '.0' : '';
    const low = `${prefix}123456789012345678901234567890${suffix}`;
    const high = `${prefix}123456789012345678901234567891${suffix}`;
    assert.equal(sourceVersion(revision, tags([high,low]), ''), high);
  }
});
