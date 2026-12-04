import { LocalSessions } from '../src/local-sessions.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const home = await mkdtemp(path.join(tmpdir(), 'ls-prefix-'));
try {
  const store = await LocalSessions.open(home, process.cwd());
  const directory = path.join(home, 'local-sessions');
  for (let start = 0; start < 10000; start += 100) {
    await Promise.all(Array.from({length: 100}, (_, i) => writeFile(path.join(directory, `local-foreign-${start+i}.json`), '{}')));
  }
  await store.list();
  const samples: number[] = [];
  for (let run = 0; run < 5; run++) {
    const begin = performance.now();
    for (let i=0; i<10; i++) assert.deepEqual(await store.list(), []);
    samples.push(performance.now()-begin);
  }
  console.log(JSON.stringify({files:10000, callsPerRun:10, samplesMs:samples, medianMs:[...samples].sort((a,b)=>a-b)[2]}));
} finally { await rm(home, {recursive:true, force:true}); }
