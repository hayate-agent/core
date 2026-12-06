import assert from 'node:assert/strict';
import test from 'node:test';
import { progressShellOperations } from '../src/runtime/shell-progress.js';

const run = async (repeat: boolean) => {
  let calls = 0;
  const operations = progressShellOperations({ async exec(_command, _cwd, options) {
    calls++;
    return new Promise<{ exitCode: number }>(resolve => {
      let n = 0;
      const output = setInterval(() => options.onData(Buffer.from(repeat ? 'same' : String(n++))), 8);
      const finish = () => { clearInterval(output); clearTimeout(done); resolve({ exitCode: 0 }); };
      const done = setTimeout(finish, 120);
      options.signal!.addEventListener('abort', finish, { once: true });
    });
  } }, 35);
  return { promise: operations.exec('fixture', process.cwd(), { onData() {} }), calls: () => calls };
};
test('repeated output cannot hide an idle process and no automatic replay occurs', async () => {
  const fixture = await run(true);
  await assert.rejects(fixture.promise, /no new output.*Effects may have occurred/);
  assert.equal(fixture.calls(), 1);
});
test('new output sustains an active operation beyond its idle interval', async () => {
  const fixture = await run(false);
  assert.equal((await fixture.promise).exitCode, 0);
});
test('caller cancellation reaches the underlying execution without a fabricated stall', async () => {
  const controller = new AbortController();
  const operations = progressShellOperations({ async exec(_c, _w, options) {
    assert.equal(options.signal!.aborted, true); return { exitCode: 130 };
  } }, 1000);
  controller.abort();
  assert.equal((await operations.exec('fixture', '.', { signal: controller.signal, onData() {} })).exitCode, 130);
});
