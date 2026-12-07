import test from 'node:test';
import assert from 'node:assert/strict';
import { hostTimeContext } from '../src/completion-budget.js';

test('missing or invalid original time anchor avoids unused Intl construction', () => {
  const Real = Intl.DateTimeFormat;
  let constructions = 0;
  Intl.DateTimeFormat = function(...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
    constructions++;
    return new Real(...args);
  } as typeof Intl.DateTimeFormat;
  try {
    const auth = { timezone: 'Europe/Berlin' } as any;
    const clock = Date.parse('2026-10-25T01:30:00Z');
    assert.equal(hostTimeContext({} as any, auth, clock), '');
    for (const operatorSentAt of [undefined, null, '', '123', 0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(hostTimeContext({ completionAnchor: { operatorSentAt } } as any, auth, clock), '');
    }
    assert.equal(constructions, 0);
    const input = { completionAnchor: { operatorSentAt: clock - 3600000 } } as any;
    assert.match(hostTimeContext(input, auth, clock), /original task:/);
    assert.equal(constructions, 1);
    assert.equal(hostTimeContext(input, auth, NaN), '');
    assert.equal(hostTimeContext(input, { timezone: 'invalid/zone' } as any, clock), '');
  } finally { Intl.DateTimeFormat = Real; }
});
