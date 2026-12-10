import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GatewayProgress } from '../src/channels/progress.js';

for (const mode of ['full', 'reduced'] as const) {
  for (const failed of [false, true]) {
    test(`${mode}: 60 overlapping starts retain aggregate ${failed ? 'failure' : 'completion'}`, async () => {
      const sent: string[] = [];
      const p = new GatewayProgress(mode, async text => { sent.push(text); });
      try {
        for (let i = 0; i < 60; i++) p.event({ type: 'tool', phase: 'start', name: 'bash' });
        for (let i = 0; i < 59; i++) p.event({ type: 'tool', phase: 'end', name: 'bash', error: failed && i === 0 });
        p.event({ type: 'tool', phase: 'end', name: 'bash' });
      } finally { await p.finish(); }
      const lines = sent.join('\n\n').split('\n\n');
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^⏳ bash/);
      assert.ok(lines[1].startsWith(failed ? '⚠ bash' : '✓ bash'));
    });
  }
}
test('distinct tool starts retain the 50-message limit', async () => {
  const sent: string[] = [];
  const p = new GatewayProgress('reduced', async text => { sent.push(text); });
  for (let i = 0; i < 60; i++) p.event({ type: 'tool', phase: 'start', name: `tool${i}` });
  await p.finish();
  assert.equal(sent.join('\n\n').split('\n\n').length, 50);
});
test('off remains silent and finish closes admission', async () => {
  const sent: string[] = [];
  const p = new GatewayProgress('off', async text => { sent.push(text); });
  for (let i = 0; i < 60; i++) p.event({ type: 'tool', phase: 'start', name: 'bash' });
  await p.finish();
  p.event({ type: 'tool', phase: 'end', name: 'bash' });
  assert.deepEqual(sent, []);
});
