import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedTopicInput } from '../src/topic-labels.js';

test('topic budget counts escaped context, candidates and array separators exactly', () => {
  const recent = [{role:'user' as const,text:'quoted " text\\ 😀\n'}];
  const candidates = [{id:'a',text:'candidate\t"',tags:['one']},{id:'b',text:'漢字',tags:['two']}];
  const full = boundedTopicInput('input',candidates,recent,3000);
  const size = JSON.stringify(full).length;
  assert.deepEqual(boundedTopicInput('input',candidates,recent,size),full);
  const smaller = boundedTopicInput('input',candidates,recent,size-1);
  assert.deepEqual(smaller.candidates,[candidates[0]]);
  assert.ok(JSON.stringify(smaller).length<=size-1);
});
test('rejected items do not consume size or comma allowance', () => {
  const large = {id:'large',text:'x'.repeat(320),tags:['one']};
  const small = {id:'small',text:'s',tags:['two']};
  const expected=boundedTopicInput('input',[small],[],3000);
  const budget=JSON.stringify(expected).length;
  assert.deepEqual(boundedTopicInput('input',[large,small],[],budget),expected);
});
test('empty input and non-finite budgets preserve existing admission semantics', () => {
  assert.deepEqual(boundedTopicInput('',[],[],0),{incoming:'',candidates:[],recent:[]});
  const items=[{id:'one',text:'text',tags:['one']}];
  assert.deepEqual(boundedTopicInput('input',items,[],NaN),boundedTopicInput('input',items,[],Infinity));
});
