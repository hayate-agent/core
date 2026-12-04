import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { projectObservation } from '../src/completion-budget.js';
import { resolveCompletionContext } from '../src/completion-context.js';
import expected from './fixtures/observation-prefilter-baseline.json' with { type: 'json' };
const inputs = [
  '', 'plain legacy observation', ' '.repeat(5)+'plain', '\ufefflegacy', '{not json', ' \n{invalid',
  'null', 'true', 'false', '42', '"toolResult"', '[]', '[{"type":"toolResult"}]', '{}',
  '\t\r\n'+JSON.stringify({type:'toolResult',toolCallId:'id',toolName:'read',text:'evidence '.repeat(100),isError:true}),
  JSON.stringify({type:'toolCall',id:'call',name:'read',arguments:{path:'fixture',offset:1}}),
  JSON.stringify({type:'assistantBlocks',blocks:[{type:'text',text:'hello'},{type:'toolCall',id:'call',name:'bash',arguments:{command:'fixture'}}]}),
  JSON.stringify({type:'other',text:'not an envelope'}),
  '😀 é plain '.repeat(200), '\ufeff'+JSON.stringify({type:'toolResult',truncated:true}),
];
for (const [i,text] of inputs.entries()) test(`baseline equivalence fixture ${i}`,()=>{
  const projections = [0,32,128,512,8000].map(limit=>projectObservation(text,'assistant',limit));
  const context = resolveCompletionContext(undefined,[],[],[{id:'entry',role:'assistant',text}]);
  const digest = createHash('sha256').update(JSON.stringify({projections,context})).digest('hex');
  assert.equal(digest,expected[i]);
});
