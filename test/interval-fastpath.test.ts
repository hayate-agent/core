import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseInterval } from '../src/interval.js';
const units: Record<string, number> = {ms:1,s:1000,m:60000,h:3600000,d:86400000};
function baseline(text: string): number | undefined {
 const s=text.trim().toLowerCase();
 if(!s || !/^(\d+d)?(\d+h)?(\d+m)?(\d+s)?(\d+ms)?$/.test(s)) return undefined;
 let total=0; for(const [,n,u] of s.matchAll(/(\d+)(ms|[smhd])/g)) total+=Number(n)*units[u];
 return Number.isSafeInteger(total)&&total>0?total:undefined;
}
const inputs=['','1m','30s','1500ms','2h','1d','1h30m','1d2h3m4s5ms','0ms','0','-1m','1.5h','1m1h','1m2m',' 1M ','1s\n','9007199254740991ms','9007199254740992ms','0001m','1msx','Infinityh'];
let seed=123456;
for(let i=0;i<5000;i++) { seed=(Math.imul(seed,1664525)+1013904223)>>>0; const n=seed%100000; inputs.push(`${n}${['ms','s','m','h','d','m1s','ms1s','x'][seed%8]}`); }
test('public parseInterval preserves fixed and seeded duration semantics',()=>{ for(const input of inputs) assert.equal(parseInterval(input),baseline(input),JSON.stringify(input)); });
