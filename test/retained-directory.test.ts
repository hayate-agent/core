import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { retainedSessionFile } from '../src/runtime/retained-session-file.js';

for (const mode of ['directory-and-file', 'only-directory', 'mtime', 'symlink']) {
  test(`retained discovery: ${mode}`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'resume-'));
    try {
      const cwd = '/fixture/workspace';
      const session = async (name: string, id: string, time: number) => {
        const file = path.join(dir, name);
        await writeFile(file, JSON.stringify({ type: 'session', id, cwd }) + '\n');
        await utimes(file, time, time);
        return file;
      };
      if (mode === 'directory-and-file' || mode === 'only-directory') {
        await mkdir(path.join(dir, 'new.jsonl'));
        await utimes(path.join(dir, 'new.jsonl'), 2000, 2000);
        if (mode === 'directory-and-file') await session('old.jsonl', 'valid', 1000);
        const found = await retainedSessionFile(dir, cwd);
        assert.equal(found?.id, mode === 'only-directory' ? undefined : 'valid');
      } else if (mode === 'mtime') {
        await session('old.jsonl', 'old', 1000);
        await session('new.jsonl', 'new', 2000);
        assert.equal((await retainedSessionFile(dir, cwd))?.id, 'new');
      } else {
        const target = await session('target.data', 'linked', 1000);
        await symlink(target, path.join(dir, 'link.jsonl'));
        assert.equal((await retainedSessionFile(dir, cwd))?.id, 'linked');
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
