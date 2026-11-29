import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FileMemoryStore } from '../src/memory-worker.js';
import { memoryConfig } from '../src/memory.js';

const fixtures = [
  { name: 'ordinary', vector: [3, 4], found: true },
  { name: 'overflowing norm', vector: [Number.MAX_VALUE, Number.MAX_VALUE], found: true },
  { name: 'subnormal norm', vector: [Number.MIN_VALUE, Number.MIN_VALUE], found: true },
  { name: 'negative overflowing norm', vector: [-Number.MAX_VALUE, -Number.MAX_VALUE], found: true },
  { name: 'zero', vector: [0, 0], found: false },
  { name: 'non-number', vector: ['3', 4], found: false },
];
for (const fixture of fixtures) test(`semantic recall: ${fixture.name}`, { timeout: 10000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'memory-norm-'));
  let store: FileMemoryStore | undefined;
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    requests++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ embedding: fixture.vector }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    await store?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const ctx = { sessionKey: 'normalization-fixture' };
  const seed = new FileMemoryStore(dir, memoryConfig());
  await seed.start();
  const entry = await seed.put(ctx, { key: 'fixture', title: 'orchard', text: 'apricots', kind: 'note', source: 'synthetic' });
  await seed.close();
  store = new FileMemoryStore(dir, memoryConfig({ scanSeconds: 60, embedding: { url: `http://127.0.0.1:${address.port}`, model: 'fixture', dimensions: 2 } }));
  await store.start();
  // Wait for the scheduled eager batch, as in embedding revalidation regressions.
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (requests > 0 && !(store as any).embeddingBusy) break;
  }
  assert.ok(requests > 0, 'eager embedding batch must execute');
  assert.equal((store as any).embeddingBusy, false);
  const hits = await store.search(ctx, 'galaxy'); // intentionally no lexical overlap
  assert.deepEqual(hits.map((hit) => hit.entry.id), fixture.found ? [entry.id] : []);
  if (fixture.found) assert.ok(Math.abs(hits[0].score - 1) < 1e-12, 'normalized cosine must remain one');
});
