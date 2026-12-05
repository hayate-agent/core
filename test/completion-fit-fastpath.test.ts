import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitsCompletionPrompt, COMPLETION_PROMPT_LIMIT as limit } from '../src/completion-budget.js';
const reference=(s:unknown)=>typeof s==='string' && s.length<=limit && Buffer.byteLength(s,'utf8')<=limit;
test('UTF-8 budget admission matches reference at boundaries and Unicode fixtures',()=>{
 for(const unit of ['a','漢','😀','\ud800','\udfff','\u0000'])for(const n of [0,1,18665,18666,18667,27999,28000,28001,55999,56000,56001]){
  const s=unit.repeat(n);assert.equal(fitsCompletionPrompt(s),reference(s),`${JSON.stringify(unit)} x ${n}`);
 }
 for(const s of [null,undefined,0,{},[],true])assert.equal(fitsCompletionPrompt(s),false);
 let seed=123456;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
 for(let i=0;i<10000;i++){
  const unit=String.fromCharCode(random()%65536,random()%65536,random()%65536);
  const s=unit.repeat(random()%20000);assert.equal(fitsCompletionPrompt(s),reference(s));
 }
});
