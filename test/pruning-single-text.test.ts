import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectToolResultPrefixes, pruningPolicy } from '../src/tool-result-pruning.js';

test('single text, empty and multi-part preserve prefix projection and references', () => {
 const policy=pruningPolicy({proactivePruneTokens:1,minResultChars:300,maxResultChars:256});
 let calls=0;
 const input=[{role:'user',content:'hi'}, {role:'toolResult',content:[]}, {role:'toolResult',content:[{type:'text',text:'α'.repeat(400)}]}, {role:'toolResult',content:[{type:'text',text:'a'},{type:'text',text:'b'}]}, {role:'toolResult',isError:true,content:[{type:'text',text:'e'.repeat(400)}]}];
 const result=projectToolResultPrefixes(input,policy,(prefix)=>{calls++;return prefix.map((m,i)=>i===prefix.length-1?{...m,content:[{type:'text',text:'short'}]}:m)});
 assert.equal(calls,1);assert.notEqual(result,input);assert.equal(result[0],input[0]);assert.equal(result[1],input[1]);assert.equal(result[3],input[3]);assert.equal(result[4],input[4]);
 assert.deepEqual(result[2],{...input[2],content:[{type:'text',text:'short'}]});
 assert.equal((input[2].content as any)[0].text.length,400);
});
