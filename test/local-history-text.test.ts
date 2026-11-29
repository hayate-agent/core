import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalSessions } from '../src/local-sessions.js';

const cases: [string, unknown, string[]][] = [
 ['string', 'hello', ['You: hello']],
 ['multipart', [{type:'text',text:'one'},{type:'image',url:'x'},{type:'text',text:'two'}], ['You: one\ntwo']],
 ['null block', [null,{type:'text',text:'ok'}], ['You: ok']],
 ['undefined block', [undefined,{type:'text',text:'ok'}], ['You: ok']],
 ['nonstring text', [{type:'text',text:42},{type:'text',text:'ok'}], ['You: ok']],
 ['object text', [{type:'text',text:{secret:'not text'}},{type:'text',text:'ok'}], ['You: ok']],
 ['object content', {type:'text',text:'not an array'}, []],
 ['number content', 42, []],
 ['primitive blocks', [false,42,'text',{type:'text',text:'ok'}], ['You: ok']],
 ['absent content', null, []],
];
for (const [name,content,expected] of cases) test(`public history: ${name}`, async () => {
 const home=await mkdtemp(path.join(os.tmpdir(),'history-text-'));
 const store=await LocalSessions.open(home,home);
 try {
  const row=await store.create();
  store.provider={active:async()=> 'record',load:async()=>({entries:[{id:'1',message:{role:'user',content}}]})} as any;
  assert.deepEqual(await store.history(row),expected);
 } finally { await store.release(); await rm(home,{recursive:true,force:true}); }
});
test('file fallback follows active branch and filters malformed blocks',async()=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'history-file-'));
 const store=await LocalSessions.open(home,home);
 try {
  const row=await store.create(); const dir=path.join(home,'sessions',row.key);await mkdir(dir,{recursive:true});
  const entries=[{id:'root',message:{role:'user',content:'start'}},{id:'abandoned',parentId:'root',message:{role:'assistant',content:'old branch'}},{id:'tip',parentId:'root',message:{role:'assistant',content:[null,{type:'text',text:12},{type:'text',text:'answer'}]}}];
  await writeFile(path.join(dir,'001.jsonl'),entries.map(x=>JSON.stringify(x)).join('\n'));
  assert.deepEqual(await store.history(row),['You: start','Agent: answer']);
 } finally {await store.release();await rm(home,{recursive:true,force:true});}
});
