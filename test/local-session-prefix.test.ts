import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { LocalSessions } from '../src/local-sessions.js';

test('cached prefix uses canonical workspace and survives reopening through a symlink', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'session-prefix-'));
  const workspace = path.join(home, 'workspace');
  const alias = path.join(home, 'alias');
  await mkdir(workspace); await symlink(workspace, alias);
  const first = await LocalSessions.open(home, alias);
  const reopened = await LocalSessions.open(home, workspace);
  try {
    const row = await first.create('Canonical');
    const expected = `local-${createHash('sha256').update(await realpath(workspace)).digest('hex').slice(0,24)}-`;
    assert.equal(row.key, expected + row.id);
    await first.release();
    assert.deepEqual((await reopened.list()).map(r => r.key), [row.key]);
    await reopened.resume(row.id);
    assert.equal(reopened.current?.key, row.key);
  } finally { await first.release(); await reopened.release(); await rm(home, {recursive:true, force:true}); }
});
