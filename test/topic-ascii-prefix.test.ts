import test from 'node:test';
import assert from 'node:assert/strict';
import {boundedTopicInput} from '../src/topic-labels.js';

test('ASCII prefix uses exact serialized budget including quotes',()=>{
 const result=boundedTopicInput('a'.repeat(2000),[],[],3000);
 assert.equal(result.incoming,'a'.repeat(1598));
});
test('Escapes, Unicode, controls and lone surrogates retain JSON width',()=>{
 for(const point of ['"','\\','\n','\x00','é','😀','\ud800']){
  const text='a'.repeat(1596)+point+'zz';
  const result=boundedTopicInput(text,[],[],3000).incoming;
  let expected='';
  for(const p of text){if(JSON.stringify(expected+p).length>1600) break;expected+=p;}
  assert.equal(result,expected);
 }
});
test('An escaping suffix beyond the admitted ASCII prefix changes nothing',()=>{
 for(const tail of ['\n','"','\\','😀']) assert.equal(boundedTopicInput('x'.repeat(1598)+tail,[],[]).incoming,'x'.repeat(1598));
});
test('Mixed public inputs respect complete classifier budget',()=>{
 for(const text of ['ASCII '.repeat(400),'😀\\"\n'.repeat(400)]){
  const result=boundedTopicInput(text,[{id:'one',text,tags:['test']}],[{role:'user',text}]);
  assert.ok(JSON.stringify(result).length<=3000);
 }
});
