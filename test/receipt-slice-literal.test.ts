import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sliceKeepingReceipts } from '../src/context-artifacts.js';
// Frozen baseline oracle from 923d9504.
const RECEIPT_FENCE = /^```improvement-experiment[^\S\r\n]*\r?\n(?:(?!^```improvement-experiment)[\s\S])*?^```[^\S\r\n]*\r?$/gm;
const RECEIPT_BUDGET = 40000;
function baseline(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let head = text.slice(0, limit);
  const fences = [...text.matchAll(RECEIPT_FENCE)];
  const lost = fences.filter(m => m.index! + m[0].length > limit);
  if (!lost.length) return head;
  const cut = Math.min(...lost.map(m => m.index!));
  if (cut < limit) head = head.slice(0, cut); // drop a half-cut fence; it is re-attached whole below
  const kept: string[] = []; let used = 0;
  for (const [f] of lost) { if (kept.includes(f) || head.includes(f) || used + f.length > RECEIPT_BUDGET) continue; kept.push(f); used += f.length; }
  return kept.length ? `${head}\n[Experiment receipts retained verbatim from the full report]\n${kept.join("\n")}` : head;
}

const fence = '```improvement-experiment\n{"execution":"performed","outcome":"improved"}\n```';
const texts = ['', 'plain'.repeat(20000), '# report\n'.repeat(1000), fence, 'prefix\n'+fence+'\nsuffix', fence+'\n'+fence, fence.replaceAll('\n','\r\n'), '```improvement-experiment\nunterminated', '```other\nx\n```', '```improvement-experimen', '😀'.repeat(200)];
for (const [i,text] of texts.entries()) test(`exact baseline output ${i}`, () => {
  for(const limit of [-1,0,1,3.5,50,100,6000,NaN,Infinity]) assert.equal(sliceKeepingReceipts(text,limit),baseline(text,limit));
});
test('lost fence retained verbatim', () => assert.ok(sliceKeepingReceipts('head\n'+fence,2).includes(fence)));
