import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sliceKeepingReceipts } from '../src/context-artifacts.js';
const fence = '```improvement-experiment\n{"execution":"performed"}\n```';
for (const [name,text,limit] of [
 ['ascii','abcdefghijk',5],
 ['emoji','abc🙂tail',4],
 ['supplementary letter','abc𐐀tail',4],
 ['pair fully included','abc🙂tail',5],
 ['lost receipt','abc🙂tail\n'+fence,4],
 ['half receipt','abc🙂\n'+fence+'\ntail',15],
 ['retained receipt',fence+'\nabc🙂tail',fence.length+5],
] as const) test(name,()=>{
 const actual=sliceKeepingReceipts(text,limit);
 assert(actual.isWellFormed());
 if(text.includes(fence)) assert(actual.includes(fence));
 else { assert(actual.length<=limit); assert(text.startsWith(actual)); }
 if(name==='ascii') assert.equal(actual,'abcde');
});
test('no shortening retains input',()=>assert.equal(sliceKeepingReceipts('🙂',2),'🙂'));
