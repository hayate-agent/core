import test from 'node:test';
import assert from 'node:assert/strict';
import { hostTimeContext } from '../src/completion-budget.js';

test('host time context shares a formatter within a call but not across zones', () => {
  const Real = Intl.DateTimeFormat;
  let constructions = 0;
  Intl.DateTimeFormat = function(...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
    constructions++;
    return new Real(...args);
  } as typeof Intl.DateTimeFormat;
  try {
    const input = { completionAnchor: { operatorSentAt: Date.parse('2026-10-25T00:30:00Z') } };
    const now = Date.parse('2026-10-25T01:30:00Z');
    const berlin = hostTimeContext(input as any, { timezone: 'Europe/Berlin' } as any, now);
    assert.match(berlin, /02:30/);
    assert.match(berlin, /original task:/);
    assert.equal(constructions, 1);
    const utc = hostTimeContext(input as any, { timezone: 'UTC' } as any, now);
    assert.match(utc, /01:30/);
    assert.match(utc, /00:30/);
    assert.equal(constructions, 2);
    assert.equal(hostTimeContext(input as any, { timezone: 'invalid/zone' } as any, now), '');
    assert.equal(hostTimeContext({} as any, { timezone: 'UTC' } as any, now), '');
    assert.equal(hostTimeContext(input as any, { timezone: 'UTC' } as any, NaN), '');
  } finally { Intl.DateTimeFormat = Real; }
});
