import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMANDS, type CommandContext } from '../src/commands.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime } from './fakes.js';

for (const name of ['loop', 'heartbeat'] as const) {
  for (const token of ['0ms', '9007199254740992ms', '1m9007199254740992ms', '60000ms', '1m', '60000MS', 'remind', 'ms']) {
    test(`/${name} ${token} does not silently reschedule invalid milliseconds`, async (t) => {
      const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60000, log: () => {} });
      harness.onStateChange = async () => {};
      t.after(() => harness.stop(0));
      const key = `${name}-${token}`;
      const result = await COMMANDS.find(c => c.name === name)!.run(`${token} synthetic`,
        { sessionKey: key, source: 'channel', text: '' } as any, { harness } as CommandContext);
      if (['0ms', '9007199254740992ms', '1m9007199254740992ms'].includes(token)) {
        assert.equal(result, 'invalid interval: use a positive duration within safe integer milliseconds');
        assert.equal(harness.state(key)[name], undefined);
      } else {
        assert.match(String(result), new RegExp(`${name} set:`));
        const freeText = ['remind', 'ms'].includes(token);
        assert.equal(harness.state(key)[name]?.everyMs, freeText ? (name === 'loop' ? 600000 : 1800000) : 60000);
        assert.equal(harness.state(key)[name]?.prompt, freeText ? `${token} synthetic` : 'synthetic');
      }
    });
  }
}
