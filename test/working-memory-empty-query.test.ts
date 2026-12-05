import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { WorkingMemory } from '../src/working-memory.js';

test('empty term queries avoid historical tokenization, retaining provider and validation behavior', async t => {
 const home = await mkdtemp(path.join(os.tmpdir(), 'wm-empty-'));
 t.after(() => rm(home, {recursive:true, force:true}));
 let providerCalls=0; const logs:string[]=[];
 const memory = new WorkingMemory(home,{capture:async()=>{},recall:async()=>{providerCalls++;return 'provider';}},()=>({enabled:true,autoCapture:true,autoRecall:true}),line=>logs.push(line));
 await mkdir(path.join(home,'working-memory'));
 const file=path.join(home,'working-memory',createHash('sha256').update('own').digest('hex')+'.json');
 const record={version:1,sessionKey:'own',entries:Array.from({length:8},(_,i)=>({id:String(i),at:i,request:'café deployment '+i,reported:'release',outcome:'completed',tools:1}))};
 await writeFile(file,JSON.stringify(record));
 for(const query of ['', '!?', 'a ab', '🦊', '\u0000']) {
  const original=String.prototype.normalize; let calls=0;
  String.prototype.normalize=function(form?:string){calls++;return original.call(this,form);};
  let result:string;
  try {result=await memory.recallWorking('own',query);}finally{String.prototype.normalize=original;}
  assert.equal(result,'');
  if(process.env.MEASURE_BASELINE) console.log(JSON.stringify({query,calls}));
  else assert.equal(calls,1);
 }
 assert.equal(await memory.recall('own','!?'),'\nprovider'); assert.equal(providerCalls,1);
 assert.match(await memory.recallWorking('own','cafe\u0301'),/Working handovers/);
 assert.equal(await memory.recallWorking('own','unrelated'),'');
 await writeFile(file,'null');
 assert.equal(await memory.recallWorking('own',''),'');
 assert.equal(logs.length,1);
});
