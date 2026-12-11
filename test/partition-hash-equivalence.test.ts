import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PartitionedJson } from '../src/partitioned-json.js';

test('partition payloads retain exact legacy SHA-256 names and roundtrip Unicode rows', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'partition-hash-'));
  try {
    const rows = ['', 'Grüße', '東京', '😀', '\ud800', '\u0000', 'x'.repeat(65536)]
      .map((text, i) => ({ id: `row-${i}`, text }));
    const document = { version: 1, rows };
    const file = path.join(dir, 'index.json');
    const store = new PartitionedJson(file, { rows: 1 });
    await store.save(document);
    const expected = rows.map(row => {
      const raw = JSON.stringify(row) + '\n';
      return { raw, hash: createHash('sha256').update(raw).digest('hex') };
    });
    assert.deepEqual((await readdir(file + '.parts')).sort(), expected.map(x => x.hash + '.json').sort());
    for (const { raw, hash } of expected) assert.equal(await readFile(path.join(file + '.parts', hash + '.json'), 'utf8'), raw);
    const original = await readFile(file, 'utf8');
    assert.deepEqual(JSON.parse(original).collections.rows.map((r: {hash:string}) => r.hash), expected.map(x => x.hash));
    await store.save(document);
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual(await new PartitionedJson(file, { rows: 1 }).load(), document);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
