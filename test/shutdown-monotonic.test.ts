import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShutdownDeadline } from '../src/shutdown-deadline.js';

for (const [name, jump] of [['stable', 0], ['wall-clock rollback', -3_600_000], ['wall-clock advance', 3_600_000]] as const) {
  test(`default shutdown budget ignores ${name}`, () => {
    const original = Date.now;
    const wall = original();
    let offset = 0;
    Date.now = () => wall + offset;
    const deadline = new ShutdownDeadline(60_000, () => {});
    try {
      offset = jump;
      const remaining = deadline.remaining();
      assert.ok(remaining >= 59_000 && remaining <= 60_000, `remaining=${remaining}`);
    } finally {
      deadline.close();
      Date.now = original;
    }
  });
}
