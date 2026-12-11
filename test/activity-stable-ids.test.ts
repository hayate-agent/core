import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TurnActivity } from '../src/activity.js';
const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0,12);
for (const parent of [undefined, '', 'synthetic-parent-😀']) {
  test(`snapshots retain hashed assignment IDs with parent ${JSON.stringify(parent)}`, () => {
    const input = { id: 'synthetic-turn-😀', parent, role: 'main' as const, context: 'operator' as const };
    const activity = new TurnActivity(input, () => {}, { enabled: false }, () => 1000);
    input.id = 'mutated'; input.parent = 'mutated';
    for (let n = 0; n < 4; n++) {
      const snapshot = activity.snapshot();
      assert.equal(snapshot.id, `turn-${digest('synthetic-turn-😀')}`);
      assert.equal(snapshot.parent, parent ? `context-${digest(parent)}` : undefined);
      snapshot.id = 'external mutation'; snapshot.parent = 'external mutation';
      activity.running();
    }
    activity.finish('completed');
    assert.equal(activity.snapshot().id, `turn-${digest('synthetic-turn-😀')}`);
  });
}
