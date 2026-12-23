import type { Message, TranscriptContext } from '@earendil-works/pi-ai';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { retainContext } from './context-artifacts.js';
import { isBoundedReadResult } from './bounded-read-result.js';

// Soft working set, distinct from physical capacity and SDK compaction. Never
// discard user/system messages, tool schemas, call bindings or images to fit.
export type RequestMetric = {request:string; stage:'projection'|'payload'|'usage'; [key:string]:number|string};
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value) ?? '');
export function requestSize(messages:readonly Message[]) {
  const parts={system:0,tools:0,user:0,assistant:0,toolResult:0};
  for(const m of messages){
    const n=estimateTokens(m)+4;
    if(m.role==='system'){
      const schema=m.toolsAdded ? Math.ceil(JSON.stringify(m.toolsAdded).length/4) : 0;
      parts.tools+=schema;parts.system+=n-schema;
    }else parts[m.role]+=n;
  }
  return {...parts,estimatedTokens:Object.values(parts).reduce((a,b)=>a+b,0)};
}
export function payloadSize(payload:unknown){
  const p=payload as Record<string,unknown>|null;
  return {payloadBytes:bytes(p),toolBytes:bytes(p?.tools),messageBytes:bytes(p?.messages??p?.input??p?.contents),systemBytes:bytes(p?.system??p?.instructions??p?.systemInstruction)};
}
export async function workerRequest(context:TranscriptContext,directory:string,limit:number,canRead=true){
  const before=requestSize(context.messages);
  const target=Math.min(16384,Math.floor(limit*0.75));
  let remaining=before.estimatedTokens, projected=0;
  const messages=context.messages.slice();
  // The latest tool exchange remains intact. Earlier text receipts are
  // retrievable by exact content hash; no assistant/tool exchange is removed.
  const lastCall=messages.findLastIndex(m=>m.role==='assistant' && m.content.some(c=>c.type==='toolCall'));
  for(let i=0;canRead && i<lastCall && remaining>target;i++){
    const m=messages[i]!;
    if(m.role!=='toolResult'||m.isError||isBoundedReadResult(m)||!m.content.every(c=>c.type==='text')||estimateTokens(m)<256) continue;
    const text=m.content.map(c=>c.type==='text'?c.text:'').join('\n');
    const saved=await retainContext(directory,text);
    if(!saved)continue;
    const excerpt=`[Earlier tool evidence, incomplete. Read ${saved.file} in ranges for the original. Never replay effects. Omitted facts are unknown.]\n${text.slice(0,128)} … ${text.slice(-96)}`;
    const next={...m,content:[{type:'text' as const,text:excerpt}]};
    const savedTokens=estimateTokens(m)-estimateTokens(next);
    if(savedTokens<=0)continue;
    messages[i]=next; remaining-=savedTokens; projected++;
  }
  const after=requestSize(messages);
  return {context:projected?{...context,messages}:context,metrics:{...after,beforeTokensEstimate:before.estimatedTokens,target,limit,projected,overTarget:Math.max(0,after.estimatedTokens-target)}};
}
