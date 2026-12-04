import test from 'node:test';
import assert from 'node:assert/strict';
import {losslessMandate} from '../src/completion-budget.js';

test('single complete lines are unchanged regardless of threshold or namespace content',()=>{
 for(const text of ['plain', 'x'.repeat(10000), 'mandate-line---'.repeat(100), '"\\😀漢字\r'.repeat(100)]) {
  for(const minimum of [undefined,0,-1,NaN,Infinity,1,160]) assert.equal(losslessMandate(text,minimum),text);
 }
 assert.equal(losslessMandate(''), '');
});
test('multiline repeats still compact with a distinct retained identity',()=>{
 const line='long operator mandate '.repeat(20);
 assert.equal(losslessMandate(`${line}\n${line}`),`[mandate-line-1]${line}\n[exact repeat of the earlier line mandate-line-1]`);
 assert.equal(losslessMandate('one\ntwo'),'one\ntwo');
});
