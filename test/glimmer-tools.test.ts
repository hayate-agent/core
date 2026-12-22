import test from 'node:test';
import assert from 'node:assert/strict';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {guardGlimmer,coordinatorExcerpt} from '../src/runtime/glimmer-tools.js';
const xml='<atem:function_calls>\n<atem:invoke name="read">\n<atem:parameter name="path">/private</atem:parameter>\n</atem:invoke>\n</atem:function_calls>';
function fixture(text:string,native=false){
 const stream=createAssistantMessageEventStream();
 const tool={type:'toolCall',id:'native',name:'plugin_dispatch',arguments:{action:'status'}};
 const message:any={role:'assistant',content:[],stopReason:native?'toolUse':'stop',timestamp:Date.now()};
 stream.push({type:'start',partial:{...message}});
 stream.push({type:'text_start',contentIndex:0,partial:{...message}});
 let seen='';for(const delta of text){seen+=delta;stream.push({type:'text_delta',delta,contentIndex:0,partial:{...message,content:[{type:'text',text:seen}]}})}
 message.content=[{type:'text',text}];stream.push({type:'text_end',contentIndex:0,content:text,partial:{...message}});
 if(native) message.content.push(tool);
 stream.push({type:'done',reason:message.stopReason,message});stream.end();return stream;
}
for(const prefix of ['', 'Vorher.\n','Vorher. '])test('no textual protocol reaches stream or transcript: '+JSON.stringify(prefix),async()=>{
 let retries=0;const guarded=guardGlimmer(fixture(prefix+xml),async()=>{retries++;return fixture('Korrigiert')});
 let text='';for await(const e of guarded){if(e.type==='text_delta')text+=e.delta;assert.doesNotMatch(JSON.stringify(e),/atem:|private/)}
 assert.equal(text,prefix.trimEnd()+'Korrigiert');assert.equal(retries,1);assert.deepEqual((await guarded.result()).content,[{type:'text',text:'Korrigiert'}]);
});
test('protocol split across blocks never reaches partial or terminal events',async()=>{
 const s=createAssistantMessageEventStream();const m:any={role:'assistant',content:[],stopReason:'stop'};
 s.push({type:'start',partial:m});
 for (const [contentIndex,delta] of ['<at','em:func','tion_calls>'].entries()) {
   m.content.push({type:'text',text:delta});s.push({type:'text_start',contentIndex,partial:m});
   s.push({type:'text_delta',contentIndex,delta,partial:m});s.push({type:'text_end',contentIndex,content:delta,partial:m});
 }
 s.push({type:'done',reason:'stop',message:m});s.end();
 const guarded=guardGlimmer(s,async()=>fixture('ok'));
 for await(const e of guarded)assert.doesNotMatch(JSON.stringify(e),/<at|em:func|tion_calls/);
 assert.equal((await guarded.result()).stopReason,'stop');
});
test('block-start protocol after ordinary text is withheld for varied chunk boundaries',async()=>{
 for (const [prefix,chunks] of [
   ['abc',['atem:function_calls>']],
   ['abc',['a','tem:func','tion_calls>']],
   ['a',['at','em:function_calls>']],
 ] as [string,string[]][]) {
   const s=createAssistantMessageEventStream();
   const m:any={role:'assistant',content:[],stopReason:'stop'};
   s.push({type:'start',partial:m});
   for (const [contentIndex,parts] of [[prefix],chunks].entries()) {
     let text='';s.push({type:'text_start',contentIndex,partial:m});
     for (const delta of parts) {text+=delta;s.push({type:'text_delta',contentIndex,delta,partial:m});}
     m.content.push({type:'text',text});s.push({type:'text_end',contentIndex,content:text,partial:m});
   }
   s.push({type:'done',reason:'stop',message:m});s.end();
   let retries=0;const guarded=guardGlimmer(s,async()=>{retries++;return fixture('ok')});
   let emitted='';for await(const e of guarded) {
     if(e.type==='text_delta') emitted+=e.delta;
     assert.doesNotMatch(JSON.stringify(e),/atem:|function_calls/);
   }
   assert.doesNotMatch(emitted,/atem:|function_calls/);
   assert.equal(retries,1);assert.equal((await guarded.result()).stopReason,'stop');
 }
});
test('no replay of a real call, no conversion of fabricated arguments',async()=>{
 const s=guardGlimmer(fixture(xml,true),async()=>assert.fail());const m=await s.result();assert.equal(m.content.length,1);assert.equal(m.content[0]?.type,'toolCall');
});
test('bounded correction; neither repeated XML nor cancellation can cause another replay',async()=>{
 let retries=0;const retry=async()=>{retries++;return fixture(xml)};
 assert.equal((await guardGlimmer(fixture(xml),retry).result()).stopReason,'error');
 assert.equal((await guardGlimmer(fixture(xml),retry,AbortSignal.abort()).result()).stopReason,'aborted');assert.equal(retries,1);
});
test('preserve ordinary text and project retained excerpt guidance only for coordinators',async()=>{
 const normal='Staaten: a < b.\nAtem: gesund.';const s=guardGlimmer(fixture(normal),async()=>assert.fail());let text='';for await(const e of s)if(e.type==='text_delta')text+=e.delta;assert.equal(text,normal);
 assert.equal(coordinatorExcerpt(normal),normal);assert.doesNotMatch(coordinatorExcerpt('[Tool evidence: excerpt, not a complete summary. Complete original at /private; use read with offset.]\nresult'),/private|with offset/);
});
