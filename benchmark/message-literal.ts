import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { message } from '../src/language.js';
const expected = message('en', 'usage.memory.recalled');
for (let i=0;i<10000;i++) message('en', 'usage.memory.recalled');
const times:number[]=[];
let checksum=0;
for(let run=0;run<5;run++) {
 const start=performance.now();
 for(let i=0;i<100000;i++) {const result=message('en','usage.memory.recalled');assert.equal(result,expected);checksum+=result.length;}
 times.push(performance.now()-start);
}
console.log(JSON.stringify({callsPerRun:100000,runs:times,medianMs:[...times].sort((a,b)=>a-b)[2],checksum}));
