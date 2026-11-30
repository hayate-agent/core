import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compactContext } from '../src/context-artifacts.js';

const cases = [
  ['ASCII', 'a'.repeat(6000)],
  ['head split', 'a'.repeat(999) + '😀' + 'b'.repeat(5000)],
  ['tail split', 'a'.repeat(5000) + '😀' + 'b'.repeat(799)],
  ['both boundaries', 'a'.repeat(999) + '😀' + 'b'.repeat(4000) + '😀' + 'c'.repeat(799)],
  ['aligned emoji', '😀'.repeat(3000)],
  ['diagnostic split', 'a'.repeat(1200) + '\nerror ' + 'b'.repeat(173) + '😀' + 'c'.repeat(5000)],
] as const;
for (const [name, text] of cases) test(name, async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ctxunicode-')));
  try {
    const result = await compactContext(dir, text, 'test');
    assert.notEqual(result, text);
    assert.equal(result.isWellFormed(), true, 'excerpt must not introduce orphan UTF-16 surrogates');
    const hash = result.match(/sha256=([a-f0-9]{64})/)![1];
    assert.equal(await readFile(path.join(dir, `${hash}.txt`), 'utf8'), text);
    if (name === 'ASCII') {
      assert.ok(result.includes('\n' + 'a'.repeat(1000) + '\n[... omitted ...]\n' + 'a'.repeat(800)));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('short valid text unchanged', async () => {
  assert.equal(await compactContext('/unused', 'hello 😀', 'test'), 'hello 😀');
});
test('retention failure returns original', async () => {
  const text = '😀'.repeat(3000);
  assert.equal(await compactContext('/dev/null/invalid', text, 'test'), text);
});
