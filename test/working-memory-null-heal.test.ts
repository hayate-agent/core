import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WorkingMemory } from '../src/working-memory.js';
const policy=()=>({enabled:true,autoCapture:true,autoRecall:true});
for(const [name,content] of [
 ['null root','null'],
 ['null entry',JSON.stringify({version:1,sessionKey:'s',entries:[null]})],
 ['wrong shape',JSON.stringify({version:1,sessionKey:'s',entries:'x'})],
 ['valid record',null],
] as const) test(`capture heals ${name} without suppressing provider capture`,async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'wm-null-')); t.after(()=>rm(home,{recursive:true,force:true}));
 let captures=0; const backend={capture:async()=>{captures++;},recall:async()=>''};
 const memory=new WorkingMemory(home,backend,policy);
 const turn=(reply:string)=>({sessionKey:'s',text:'Slack',reply,outcome:'completed' as const});
 await memory.capture(turn('First Slack decision'));
 const dir=path.join(home,'working-memory'), file=path.join(dir,(await readdir(dir))[0]!);
 if(content!==null) await writeFile(file,content);
 await memory.capture(turn('Second Slack decision'));
 assert.equal(captures,2);
 const recalled=await new WorkingMemory(home,backend,policy).recallWorking('s','Slack');
 assert.match(recalled,/Second Slack decision/);
 const stored=JSON.parse(await readFile(file,'utf8'));
 assert.equal(stored.entries.length,content===null?2:1);
});
