import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RunRegistry } from '../src/api/runs.js';

async function fixture(t: any) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'listener-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runs = new RunRegistry(path.join(dir, 'runs.json'));
  const run = runs.create({ session_key: 'test' });
  return { runs, run, file: path.join(dir, 'runs.json') };
}

test('a throwing event consumer does not escape progress or starve healthy consumers', async t => {
  const { runs, run } = await fixture(t);
  runs.subscribe(run.run_id, -1, () => { throw new Error('disconnected consumer'); });
  const seen: any[] = [];
  runs.subscribe(run.run_id, -1, e => seen.push(e));
  assert.doesNotThrow(() => runs.progress(run.run_id, 'hello'));
  assert.equal(seen.at(-1)?.data.text, 'hello');
});

for (const failure of ['terminal', 'close'] as const) {
  test(`throwing ${failure} consumer cannot reject durable finish or block healthy closure`, async t => {
    const { runs, run, file } = await fixture(t);
    runs.subscribe(run.run_id, -1, e => {
      if (failure === 'close' ? e === null : e?.data.event === 'run.completed') throw new Error('consumer failure');
    });
    const seen: any[] = [];
    runs.subscribe(run.run_id, -1, e => seen.push(e));
    assert.equal(await runs.finish(run.run_id, 'done'), true);
    assert.equal(seen.at(-2)?.data.event, 'run.completed');
    assert.equal(seen.at(-1), null);
    const loaded = new RunRegistry(file); await loaded.load();
    assert.equal(loaded.get(run.run_id)?.output, 'done');
    assert.equal(loaded.get(run.run_id)?.status, 'completed');
  });
}

test('normal unsubscribe prevents later notifications', async t => {
  const { runs, run } = await fixture(t);
  const seen: any[] = [];
  const sub = runs.subscribe(run.run_id, -1, e => seen.push(e));
  runs.progress(run.run_id, 'one'); sub.unsubscribe();
  runs.progress(run.run_id, 'two'); await runs.finish(run.run_id, 'done');
  assert.equal(seen.length, 2);
});
