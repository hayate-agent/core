import {test} from 'node:test';
import assert from 'node:assert/strict';
import {summarizeMetrics,type WorkerMetrics} from '../src/benchmark/metrics.js';

test('numeric metric aggregation preserves ordered sums and caller input',()=>{
  for(const values of [[],[0],[-0,0],[1,2,3],[1e20,1,-1e20],[Infinity,-Infinity],[NaN,1],Array.from({length:10000},(_,i)=>i%31)]) {
    const rows:WorkerMetrics[]=values.map(v=>({assistantTurns:v,inputTokens:v*2,outputTokens:v*3,reasoningChars:v*4,toolCalls:v*5,durationMs:1}));
    const before=structuredClone(rows);
    const summary=summarizeMetrics(rows);
    for(const key of ['assistantTurns','inputTokens','outputTokens','reasoningChars','toolCalls'] as const) {
      assert.equal(summary[key],rows.reduce((sum,row)=>sum+row[key],0));
    }
    assert.deepEqual(rows,before);
  }
});
