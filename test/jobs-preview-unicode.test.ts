import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS } from '../src/commands.js';

const command = COMMANDS.find(c => c.name === 'jobs')!;
const cases: [string, string, string][] = [
  ['ASCII', 'a'.repeat(145), 'a'.repeat(140)],
  ['BMP', '界'.repeat(145), '界'.repeat(140)],
  ['short supplementary', 'hello 😀', 'hello 😀'],
  ['exact supplementary', 'a'.repeat(138) + '😀', 'a'.repeat(138) + '😀'],
  ['split emoji', 'a'.repeat(139) + '😀tail', 'a'.repeat(139)],
  ['split historic script', 'a'.repeat(139) + '𐐷tail', 'a'.repeat(139)],
  ['after boundary', 'a'.repeat(140) + '😀', 'a'.repeat(140)],
  ['empty', '', ''],
];
for (const mode of ['list', 'show']) for (const [label, original, expected] of cases) {
  test(`/jobs ${mode}: ${label}`, async () => {
    const job = { id: 'job-1', generation: 1, backgroundJob: true, original, technical: { state: 'queued', evidence: '' } };
    const ctx = {
      admins: [],
      harness: {
        isAcceptingChannelInput: () => true,
        opts: { taskLifecycle: { explicitChatJobs: true }, executionStore: {
          sessionTaskIds: () => new Set(['job-1']), tasks: () => [job],
        } },
        orderRuntime: () => undefined,
        backgroundJobQuestions: () => [],
      },
    };
    const input = { source: 'channel', operatorSurface: true, sessionKey: 'fixture' };
    const result = await command.run(mode === 'show' ? 'show job-1' : '', input as any, ctx as any);
    assert.equal(result, `job-1 · queued · ${expected}`);
    assert.equal(job.original, original, 'durable task text must not change');
  });
}
