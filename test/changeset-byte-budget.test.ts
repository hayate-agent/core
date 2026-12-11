import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { captureChangeset } from '../src/changeset.js';

test('untracked Unicode frames preserve exact diff, fingerprint and cumulative byte budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'changeset-bytes-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
    const base = git('rev-parse', 'HEAD');
    let diff = '';
    for (const [file, body] of [['a.txt', 'ä漢😀'.repeat(100)], ['b.txt', 'plain\n']]) {
      await writeFile(join(root, file), body, { mode: 0o644 });
      diff += `\nUntracked file ${JSON.stringify(file)} (${Buffer.byteLength(body)} bytes, mode 100644)\n${body}\n`;
    }
    const result = await captureChangeset(root, 'HEAD');
    assert.equal(result.diff, diff);
    assert.deepEqual(result.files, ['a.txt', 'b.txt']);
    assert.equal(result.fingerprint, createHash('sha256').update(base).update('\0').update(diff).digest('hex'));
    // Each file is individually below the cap; the aggregate crosses it in UTF-8 bytes.
    await writeFile(join(root, 'c.txt'), '漢'.repeat(100000));
    await writeFile(join(root, 'd.txt'), '漢'.repeat(100000));
    await assert.rejects(captureChangeset(root, 'HEAD'), /Changeset exceeds review size limit/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
