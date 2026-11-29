import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readdir, writeFile, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WorkingMemory } from '../src/working-memory.js';
const policy=()=>({enabled:true,autoCapture:true,autoRecall:true});
const backend={recall:async()=>'',capture:async()=>{}};
async function home(t:any){const h=await mkdtemp(path.join(os.tmpdir(),'wm-heal-'));t.after(()=>rm(h,{recursive:true,force:true}));return h;}
const turn=(reply:string)=>({sessionKey:'s',text:'Slack',reply,outcome:'completed' as const});
for (const [name,content] of [['truncated JSON','{"version":1,"sess'],['wrong shape','{"version":1,"sessionKey":"s","entries":"x"}']] as const)
test(`a corrupt working-memory file (${name}) heals on the next capture`,async t=>{
 const h=await home(t);const m=new WorkingMemory(h,backend,policy);
 await m.capture(turn('First Slack decision'));
 const dir=path.join(h,'working-memory');const f=path.join(dir,(await readdir(dir))[0]!);
 await writeFile(f,content);
 await m.capture(turn('Second Slack decision'));
 assert.match(await m.recall('s','Slack'),/Second Slack decision/);
 assert.equal(JSON.parse(await readFile(f,'utf8')).entries.length,1);
});
test('an unsafe (symlinked) working-memory file is still refused, not overwritten',async t=>{
 const h=await home(t);const m=new WorkingMemory(h,backend,policy);
 await m.capture(turn('First Slack decision'));
 const dir=path.join(h,'working-memory');const f=path.join(dir,(await readdir(dir))[0]!);
 const target=path.join(h,'victim.json');await writeFile(target,'keep');await rm(f);await symlink(target,f);
 await m.capture(turn('Second Slack decision'));
 assert.equal(await readFile(target,'utf8'),'keep');
});
