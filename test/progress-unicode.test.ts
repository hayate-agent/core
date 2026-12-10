import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayProgress } from '../src/channels/progress.js';

const safe = (s: string, n: number) => {
  const p = s.slice(0, n);
  return /[\uD800-\uDBFF]$/.test(p) && /^[\uDC00-\uDFFF]/.test(s.slice(n)) ? p.slice(0, -1) : p;
};
async function render(events: {name: string; detail: string}[], mode: 'full' | 'reduced' | 'off' = 'full') {
  const sent: string[] = [];
  const p = new GatewayProgress(mode, async text => { sent.push(text); });
  for (const e of events) p.event({type: 'tool', phase: 'start', ...e});
  await p.finish();
  return sent;
}
for (const char of ['😀', '𐐀']) test(`detail boundary ${char}`, async () => {
  const detail = 'a'.repeat(1999) + char + 'tail';
  const sent = await render([{name: 'read', detail}]);
  assert.deepEqual(sent, ['⏳ read\n' + safe(detail, 2000)]);
  assert.ok(sent.every(s => s.isWellFormed()));
});
test('multi-tool batch boundary', async () => {
  const events = [0,1,2].map(i => ({name: `read${i}`, detail: 'x'.repeat(1990)}));
  const before = events.map(e => `⏳ ${e.name}\n${e.detail}`).join('\n\n') + '\n\n⏳ read3\n';
  events.push({name: 'read3', detail: 'y'.repeat(7999 - before.length) + '😀tail'});
  const raw = events.map(e => `⏳ ${e.name}\n${e.detail}`).join('\n\n');
  assert.equal(raw.charCodeAt(7999), 0xD83D);
  const sent = await render(events);
  assert.deepEqual(sent, [safe(raw, 8000)]);
  assert.ok(sent[0].isWellFormed()); assert.ok(sent[0].length <= 8000);
});
test('BMP detail budget unchanged', async () => {
  assert.deepEqual(await render([{name: 'read', detail: 'x'.repeat(2001)}]), ['⏳ read\n' + 'x'.repeat(2000)]);
});
test('short supplementary and exact pair boundary unchanged', async () => {
  for (const detail of ['a😀b', 'a'.repeat(1998) + '😀'])
    assert.deepEqual(await render([{name: 'read', detail}]), ['⏳ read\n' + detail]);
});
test('MCP detail still suppressed', async () => {
  assert.deepEqual(await render([{name: 'mcp__test__read', detail: 'x'.repeat(1999) + '😀'}]), ['⏳ MCP · mcp__test__read']);
});
test('reduced and off unchanged', async () => {
  assert.deepEqual(await render([{name: 'read', detail: '😀'}], 'reduced'), ['⏳ read started']);
  assert.deepEqual(await render([{name: 'read', detail: '😀'}], 'off'), []);
});
