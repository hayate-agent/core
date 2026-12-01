import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkingMemory } from '../src/working-memory.js';
const fixtures = [
 ['composed request, decomposed query', 'café', 'cafe\u0301', true],
 ['decomposed request, composed query', 'cafe\u0301', 'café', true],
 ['composed ring, decomposed query', 'Ångström', 'A\u030angstro\u0308m', true],
 ['decomposed ring, composed query', 'A\u030angstro\u0308m', 'Ångström', true],
 ['composed Hangul, decomposed query', '가나다', '\u1100\u1161\u1102\u1161\u1103\u1161', true],
 ['decomposed Hangul, composed query', '\u1100\u1161\u1102\u1161\u1103\u1161', '가나다', true],
 ['case folding remains', 'CAFÉ', 'café', true],
 ['ASCII remains', 'release', 'RELEASE', true],
 ['accent is not stripped', 'café', 'cafe', false],
 ['decomposed accent is not stripped', 'cafe\u0301', 'cafe', false],
 ['unrelated word', 'café', 'deployment', false],
] as const;
for (const [label, stored, query, expected] of fixtures) test(label, async t => {
 const home = await mkdtemp(path.join(os.tmpdir(), 'wm-nfc-'));
 t.after(() => rm(home, {recursive:true, force:true}));
 const memory = new WorkingMemory(home, {capture:async()=>{}, recall:async()=>''}, () => ({enabled:true,autoCapture:true,autoRecall:true}));
 await memory.captureWorking({sessionKey:'own',id:'fixture',text:stored,reply:'reported',outcome:'completed'});
 const result = await memory.recallWorking('own', query);
 assert.equal(Boolean(result), expected);
 assert.equal(await memory.recallWorking('foreign', query), '');
 const [file] = await readdir(path.join(home,'working-memory'));
 const record = JSON.parse(await readFile(path.join(home,'working-memory',file!), 'utf8'));
 assert.equal(record.entries[0].request, stored);
 assert.equal(record.entries[0].reported, 'reported');
});
test('canonical equivalence also applies to reported text', async t => {
 const home = await mkdtemp(path.join(os.tmpdir(), 'wm-nfc-'));
 t.after(() => rm(home, {recursive:true, force:true}));
 const memory = new WorkingMemory(home, {capture:async()=>{}, recall:async()=>''}, () => ({enabled:true,autoCapture:true,autoRecall:true}));
 await memory.captureWorking({sessionKey:'own',text:'other',reply:'cafe\u0301',outcome:'completed'});
 assert.match(await memory.recallWorking('own', 'café'), /Working handovers/);
});
