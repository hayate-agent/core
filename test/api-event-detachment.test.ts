import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RunRegistry } from '../src/api/runs.js';

async function fixture(t: any) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runs = new RunRegistry(path.join(dir, 'runs.json'));
  const run = runs.create({ session_key: 'test' });
  return { runs, id: run.run_id };
}

test('replay consumers cannot rewrite retained text or sequence', async t => {
  const { runs, id } = await fixture(t);
  runs.progress(id, 'original');
  const first = runs.subscribe(id, -1, () => {});
  const expected = structuredClone(first.replay);
  first.replay.at(-1)!.data.text = 'changed';
  first.replay.at(-1)!.seq = 999;
  assert.deepEqual(runs.subscribe(id, -1, () => {}).replay, expected);
});

test('nested replay usage is detached', async t => {
  const { runs, id } = await fixture(t);
  runs.turnEvent(id, { type: 'usage', input: 1, output: 2, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
  const first = runs.subscribe(id, -1, () => {});
  (first.replay.at(-1)!.data.usage as any).input_tokens = 999;
  assert.equal((runs.subscribe(id, -1, () => {}).replay.at(-1)!.data.usage as any).input_tokens, 1);
});

test('live consumer cannot change the next consumer payload or retained event', async t => {
  const { runs, id } = await fixture(t);
  runs.subscribe(id, -1, e => { if (e?.data.text) e.data.text = 'changed'; });
  const seen: any[] = [];
  runs.subscribe(id, -1, e => seen.push(e));
  runs.progress(id, 'original');
  assert.equal(seen.at(-1).data.text, 'original');
  assert.equal(runs.subscribe(id, -1, () => {}).replay.at(-1)!.data.text, 'original');
});

test('normal completion and replay remain available', async t => {
  const { runs, id } = await fixture(t);
  const seen: any[] = [];
  runs.subscribe(id, -1, e => seen.push(e));
  await runs.finish(id, 'done');
  assert.equal(seen.at(-1), null);
  const replay = runs.subscribe(id, -1, () => {});
  assert.equal(replay.closed, true);
  assert.equal(replay.replay.at(-1)!.data.output, 'done');
});
