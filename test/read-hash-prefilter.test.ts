import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isBoundedReadResult, boundedReadDetails } from '../src/bounded-read-result.js';
function baseline(message:any):boolean {
 if (message.toolName !== 'read' || message.isError || !Array.isArray(message.content) || message.content.length !== 1) return false;
 const part=message.content[0];
 if(part?.type!=='text'||typeof part.text!=='string'||part.text.length>12000)return false;
 const receipt=message.details?.hayateReadRange;
 return receipt?.version===1 && receipt.resultHash===createHash('sha256').update(part.text).digest('hex');
}
test('matches baseline for 1000 persisted receipt fixtures without mutation',()=>{
 for(let i=0;i<1000;i++){
  const text=['','abc','漢😀','\ud800','a'.repeat(12001)][i%5]!;
  const valid=boundedReadDetails(text).hayateReadRange.resultHash;
  const hashes=[valid,valid.toUpperCase(),'',null,42,{},[], 'x'.repeat(64), 'x'.repeat(65),false];
  const message={toolName:i%19===0?'bash':'read',isError:i%23===0,content:[{type:'text',text}],details:{hayateReadRange:{version:i%17===0?2:1,resultHash:hashes[Math.floor(i/5)%10]}}};
  const before=JSON.stringify(message);assert.equal(isBoundedReadResult(message),baseline(message),`fixture ${i}`);assert.equal(JSON.stringify(message),before);
 }
});
test('authentic host receipt remains accepted, missing and malformed hashes rejected',()=>{
 const message={toolName:'read',content:[{type:'text',text:'hello'}],details:boundedReadDetails('hello')};
 assert.equal(isBoundedReadResult(message),true);
 for(const resultHash of [undefined,null,12,'', 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(65)]) assert.equal(isBoundedReadResult({...message,details:{hayateReadRange:{version:1,resultHash}}}),false);
});
