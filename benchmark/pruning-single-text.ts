import { projectToolResultPrefixes, pruningPolicy } from '../src/tool-result-pruning.js';
import { performance } from 'node:perf_hooks';
const policy=pruningPolicy({proactivePruneTokens:100000000});
const project=()=>{throw Error('unexpected projection')};
function run(parts:number){
 const messages=Array.from({length:3000},()=>({role:'toolResult',content:Array.from({length:parts},()=>({type:'text',text:'α result '.repeat(20)}))}));
 let sum=0; const times:number[]=[];
 for(let r=-2;r<7;r++){const start=performance.now();for(let i=0;i<100;i++)sum+=projectToolResultPrefixes(messages,policy,project).length;if(r>=0)times.push(performance.now()-start);}
 return {median:times.toSorted((a,b)=>a-b)[3],times,checksum:sum};
}
console.log(JSON.stringify({single:run(1),multi:run(3)}));
