import { test } from 'node:test';
import { heavy } from './heavy.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { loadAttachments } from '../src/attachments.js';
import { Harness } from '../src/harness.js';
import { PiSession } from '../src/runtime/pi.js';
import { StateStore } from '../src/state.js';
import { ExecutionStore } from '../src/execution.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';
const sessionKey = 'mem:room1';
const directory = (root: string, key = sessionKey) => path.join(root, createHash('sha256').update(key).digest('hex'));
const png = Buffer.from([137,80,78,71,13,10,26,10]);
async function fixture(root: string) {
  const sha256 = createHash('sha256').update(png).digest('hex');
  await mkdir(directory(root)); await writeFile(path.join(directory(root), sha256), png);
  return { sessionKey, sha256, size: png.length, name: 'untrusted.png' };
}
test('explicit followUp overrides busy default while the current turn has an attachment', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachment-mode-'));
  try {
    const ref = await fixture(root);
    const runtime = new FakeRuntime();
    const harness = new Harness({ runtime, attachmentRoot: root, busyMode: 'interrupt' });
    harness.addChannel(new MemoryChannel());
    await harness.sessionFor(sessionKey);
    const session = runtime.sessions.get(sessionKey)!;
    const release = session.hold();
    try {
      await harness.submit({ ...msg('describe'), attachments: [ref] });
      for (const deadline = Date.now() + 10000; !session.prompts.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(session.prompts.length, 1, 'attachment prompt started');
      await harness.submit({ ...msg('follow-up'), deliveryMode: 'followUp' });
      assert.deepEqual(session.followUps, ['follow-up']);
      assert.equal(session.options[0].images?.length, 1);
    } finally { release(); await harness.drained(); }
    assert.equal(session.prompts.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('explicit followUp delivers validated new image to the running native queue', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachment-followup-'));
  try {
    const ref = await fixture(root);
    const runtime = new FakeRuntime();
    const harness = new Harness({ runtime, attachmentRoot: root, busyMode: 'interrupt' });
    harness.addChannel(new MemoryChannel());
    await harness.sessionFor(sessionKey);
    const session = runtime.sessions.get(sessionKey)!;
    let received: { text: string; images: unknown } | undefined;
    session.followUp = async (text, images) => { received = { text, images }; return 'queued'; };
    const release = session.hold();
    try {
      await harness.submit(msg('running'));
      for (const deadline = Date.now() + 10000; !session.prompts.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(session.prompts.length, 1);
      await harness.submit({ ...msg('inspect'), deliveryMode: 'followUp', attachments: [ref] });
      assert.match(received!.text, /Untrusted inbound attachments/);
      assert.deepEqual(received!.images, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
    } finally { release(); await harness.drained(); }
    assert.equal(session.prompts.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('explicit steer delivers a validated new image despite queue default', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachment-steer-'));
  try {
    const ref = await fixture(root);
    const runtime = new FakeRuntime();
    const harness = new Harness({ runtime, attachmentRoot: root, busyMode: 'queue' });
    harness.addChannel(new MemoryChannel());
    await harness.sessionFor(sessionKey);
    const session = runtime.sessions.get(sessionKey)!;
    let received: { text: string; images: unknown } | undefined;
    session.steer = async (text, images) => { received = { text, images }; };
    const release = session.hold();
    try {
      await harness.submit(msg('running'));
      for (const deadline = Date.now() + 10000; !session.prompts.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(session.prompts.length, 1);
      await harness.submit({ ...msg('inspect'), deliveryMode: 'steer', attachments: [ref] });
      assert.match(received!.text, /Untrusted inbound attachments/);
      assert.deepEqual(received!.images, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
    } finally { release(); await harness.drained(); }
    assert.equal(session.prompts.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const mode of ['followUp', 'steer'] as const) for (const lifecycle of [false, true]) {
  test(`${mode} with an image on a text-only model rejects without replay or duplicate (lifecycle ${lifecycle})`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), `attachment-${mode}-unsupported-`));
    try {
      const ref = await fixture(root);
      const runtime = new FakeRuntime();
      const executionStore = new ExecutionStore(path.join(root, 'executions.json')); await executionStore.load();
      const harness = new Harness({ runtime, attachmentRoot: root, executionStore, taskLifecycle: { enabled: lifecycle } });
      harness.addChannel(new MemoryChannel());
      await harness.sessionFor(sessionKey);
      const session = runtime.sessions.get(sessionKey)!;
      let nativeCalls = 0;
      const pi = new PiSession({ model: { input: ['text'] }, followUp: async () => { nativeCalls++; return 'queued'; }, steer: async () => { nativeCalls++; } } as never, {} as never, {});
      session.followUp = pi.followUp.bind(pi);
      session.steer = pi.steer.bind(pi);
      const release = session.hold();
      try {
        await harness.submit(msg('running'));
        for (const deadline = Date.now() + 10000; !session.prompts.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(session.prompts.length, 1);
        const input = { ...msg('inspect'), id: `rejected-${mode}`, deliveryMode: mode, attachments: [ref] };
        await assert.rejects(harness.accept(input), /image/i);
        await assert.rejects(harness.accept({ ...input }), /image/i);
        const state = harness.state(sessionKey);
        assert.equal(nativeCalls, 0);
        assert.equal(state.heldRecoveryInputs?.length ?? 0, 0);
        assert.equal(state.queue.length, 0);
        assert.ok(harness.seenIds().includes(input.id));
        const task = state.tasks?.find(t => t.id === input.id);
        if (!lifecycle) assert.ok(task, 'independent mandate must be retained');
        if (task) { assert.equal(task.state, 'blocked'); assert.equal(task.explicitBlocked, true); }
        const restored = new Harness({ runtime: new FakeRuntime(), attachmentRoot: root });
        restored.restoreSessions(harness.snapshotSessions());
        restored.restoreSeen(harness.seenIds());
        await assert.rejects(restored.accept({ ...input }), /image/i);
        assert.equal(restored.state(sessionKey).heldRecoveryInputs?.length ?? 0, 0);
        assert.equal(restored.pendingInputs().length, 0);
      } finally { release(); await harness.drained(); }
      assert.equal(session.prompts.length, 1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

for (const mode of ['followUp', 'steer'] as const) {
  test(`explicit ${mode} holds an unreadable image instead of changing delivery mode`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), `attachment-${mode}-missing-`));
    try {
      const ref = await fixture(root);
      await rm(path.join(directory(root), ref.sha256));
      const runtime = new FakeRuntime();
      const harness = new Harness({ runtime, attachmentRoot: root, busyMode: 'interrupt' });
      harness.addChannel(new MemoryChannel());
      await harness.sessionFor(sessionKey);
      const session = runtime.sessions.get(sessionKey)!;
      let nativeCalls = 0;
      session.followUp = async () => { nativeCalls++; return 'queued'; };
      session.steer = async () => { nativeCalls++; };
      const release = session.hold();
      try {
        await harness.submit(msg('running'));
        for (const deadline = Date.now() + 10000; !session.prompts.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(session.prompts.length, 1);
        const input = { ...msg('inspect'), id: `missing-${mode}`, deliveryMode: mode, attachments: [ref] };
        // Exercise the post-admission handoff after bytes disappear between validation and delivery.
        await (harness as unknown as { submitForeground(input: typeof input): Promise<void> }).submitForeground(input);
        const state = harness.state(sessionKey);
        assert.equal(nativeCalls, 0);
        assert.equal(state.heldRecoveryInputs?.length, 1);
        assert.equal(state.heldRecoveryInputs?.[0].nativeFollowUpAttempted, undefined);
        assert.equal(state.queue.length, 0);
      } finally { release(); await harness.drained(); }
      assert.equal(session.prompts.length, 1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('uncertain native image steer is held and not replayed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachment-steer-uncertain-'));
  try {
    const ref = await fixture(root);
    const runtime = new FakeRuntime();
    const harness = new Harness({ runtime, attachmentRoot: root });
    harness.addChannel(new MemoryChannel());
    await harness.sessionFor(sessionKey);
    const session = runtime.sessions.get(sessionKey)!;
    let calls = 0;
    session.steer = async () => { calls++; throw Error('uncertain effect'); };
    const release = session.hold();
    try {
      await harness.submit(msg('running'));
      for (const deadline = Date.now() + 10000; !session.prompts.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(session.prompts.length, 1);
      await harness.submit({ ...msg('inspect'), deliveryMode: 'steer', attachments: [ref] });
    } finally { release(); await harness.drained(); }
    assert.equal(calls, 1);
    assert.deepEqual(session.prompts, ['running']);
    assert.equal(harness.state(sessionKey).heldRecoveryInputs?.[0]?.text, 'inspect');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native text steer that applies then rejects is held and not replayed', async () => {
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime });
  harness.addChannel(new MemoryChannel());
  await harness.sessionFor(sessionKey);
  const session = runtime.sessions.get(sessionKey)!;
  let calls = 0;
  const applySteer = session.steer.bind(session);
  session.steer = async (text, images) => { calls++; await applySteer(text, images); throw Error('uncertain effect'); };
  const release = session.hold();
  try {
    await harness.submit(msg('running'));
    for (const deadline = Date.now() + 10000; !session.prompts.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(session.prompts.length, 1);
    await harness.submit({ ...msg('inspect'), deliveryMode: 'steer' });
  } finally { release(); await harness.drained(); }
  assert.equal(calls, 1);
  assert.deepEqual(session.steered, ['inspect']);
  assert.deepEqual(session.prompts, ['running']);
  assert.equal(harness.state(sessionKey).heldRecoveryInputs?.[0]?.text, 'inspect');
});

test('persisted accepted inbox restores into actual model image inputs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachments-'));
  let restored: Harness | undefined;
  try {
    const ref = await fixture(root);
    const store = new StateStore(path.join(root, 'state.json'));
    const first = new Harness({ runtime: new FakeRuntime(), attachmentRoot: root });
    first.paused = true;
    first.onStateChange = () => store.save({ version: 1, paused: true, busyMode: 'queue', sessions: first.snapshotSessions(), pending: first.pendingInputs() });
    await first.accept({ ...msg('describe'), id: 'image-input', attachments: [ref] });
    const saved = await new StateStore(store.file).load();
    assert.equal(saved!.pending!.length, 1);
    assert.equal(JSON.stringify(saved).includes(png.toString('base64')), false);
    const runtime = new FakeRuntime();
    restored = new Harness({ runtime, attachmentRoot: root }); restored.addChannel(new MemoryChannel());
    restored.restoreSessions(saved!.sessions); restored.restorePending(saved!.pending!);
    await restored.start();
    restored.releaseRestored();
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && !runtime.sessions.get(sessionKey)?.prompts.length;) await new Promise(r => setTimeout(r, 5));
    const session = runtime.sessions.get(sessionKey)!;
    assert.ok(session.prompts[0].includes('Untrusted inbound attachments'));
    assert.deepEqual(session.options[0].images, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
  } finally { await restored?.drained(); await restored?.stop(0, 30_000); await rm(root, { recursive: true, force: true }); }
});
for (const restoredInput of [false, true]) test(`image-only first message reaches the model with task lifecycle enabled (restored: ${restoredInput})`, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'image-only-'));
  let harness: Harness | undefined;
  try {
    const ref = await fixture(root);
    const store = new ExecutionStore(path.join(root, 'executions.json')); await store.load();
    const runtime = new FakeRuntime();
    harness = new Harness({ runtime, attachmentRoot: root, executionStore: store, taskLifecycle: { enabled: true } });
    harness.addChannel(new MemoryChannel());
    harness.onStateChange = async () => {};
    await harness.start();
    const input = { ...msg(''), id: 'image-only', attachments: [ref] };
    if (restoredInput) { harness.restorePending([input]); harness.releaseRestored(); }
    else await harness.accept(input);
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && !runtime.sessions.get(sessionKey)?.prompts.length;) await new Promise(r => setTimeout(r, 5));
    const session = runtime.sessions.get(sessionKey);
    assert.ok(session?.prompts.length, 'image-only input must reach the runtime');
    assert.deepEqual(session.options[0].images, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
    const tasks = store.tasks();
    assert.equal(tasks.length, 1);
    assert.match(tasks[0].original, /Host metadata.*attachment without text/);
    assert.equal(input.text, '');
  } finally {
    // Observing a prompt is not turn/persistence settlement. Keep the durable
    // store until the real harness owner has finished all task-book writes.
    await harness?.drained();
    await harness?.stop(0, 30_000);
    await rm(root, { recursive: true, force: true });
  }
});
test('task enrollment failure holds the accepted input instead of crashing or dropping it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'image-enrollment-'));
  let harness: Harness | undefined;
  try {
    const ref = await fixture(root);
    const store = new ExecutionStore(path.join(root, 'executions.json')); await store.load();
    store.enrollTask = async () => { throw Error('simulated enrollment failure'); };
    const runtime = new FakeRuntime();
    harness = new Harness({ runtime, attachmentRoot: root, executionStore: store, taskLifecycle: { enabled: true } });
    harness.onStateChange = async () => {};
    await harness.start();
    await harness.accept({ ...msg(''), id: 'held-image', attachments: [ref] });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(harness.pendingInputs().some(input => input.id === 'held-image'), true);
    assert.equal(runtime.sessions.size, 0);
  } finally { await harness?.stop(0, 30_000); await rm(root, { recursive: true, force: true }); }
});
test('cross-session, relabelled and API references are rejected before acceptance', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachments-'));
  try {
    const ref = await fixture(root);
    const harness = new Harness({ runtime: new FakeRuntime(), attachmentRoot: root });
    const input = { ...msg('steal'), id: 'foreign', sessionKey: 'mem:other', attachments: [ref] };
    await assert.rejects(harness.accept(input), /Invalid/);
    await assert.rejects(harness.accept({ ...input, attachments: [{ ...ref, sessionKey: 'mem:other' }] }), /ENOENT/);
    await assert.rejects(harness.accept({ ...msg('api'), source: 'api', attachments: [ref] }), /channel ingress/);
    assert.deepEqual(harness.pendingInputs(), []);
    // A denied ID was never marked seen: a corrected owned reference is accepted.
    harness.paused = true; harness.onStateChange = async () => {};
    await harness.accept({ ...msg('owned'), id: 'foreign', attachments: [ref] });
    assert.equal(harness.pendingInputs().length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('submit and enqueue reject invalid sources and foreign ownership before queueing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachments-'));
  try {
    const ref = await fixture(root);
    const harness = new Harness({ runtime: new FakeRuntime(), attachmentRoot: root });
    harness.paused = true;
    for (const source of ['api', 'host', 'cron'] as const) {
      const input = { ...msg('denied'), source, attachments: [ref] };
      await assert.rejects(harness.submit(input), /channel ingress/);
      assert.throws(() => harness.enqueue(input), /channel ingress/);
    }
    const foreign = { ...msg('denied'), sessionKey: 'mem:other', attachments: [ref] };
    await assert.rejects(harness.submit(foreign), /Invalid/);
    assert.throws(() => harness.enqueue(foreign), /Invalid/);
    const relabelled = { ...foreign, attachments: [{ ...ref, sessionKey: 'mem:other' }] };
    await assert.rejects(harness.submit(relabelled), /ENOENT/);
    assert.deepEqual(harness.pendingInputs(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('restored forged inputs cannot deliver any image or text to runtime', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachments-'));
  try {
    const ref = await fixture(root);
    for (const patch of [
      { source: 'api' as const },
      { sessionKey: 'mem:other' },
      { sessionKey: 'mem:other', attachments: [{ ...ref, sessionKey: 'mem:other' }] },
    ]) {
      const runtime = new FakeRuntime();
      const harness = new Harness({ runtime, attachmentRoot: root });
      harness.addChannel(new MemoryChannel());
      harness.restorePending([{ ...msg('forged'), attachments: [ref], ...patch }]);
      await harness.start(); harness.releaseRestored();
      for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 2));
      assert.equal([...runtime.sessions.values()].reduce((n, session) => n + session.prompts.length, 0), 0);
      await harness.stop();
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('FIFO attachment admission rejects promptly without a writer or a blocked worker thread', heavy({ timeout: 5000 }), async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachments-fifo-'));
  try {
    const ref = await fixture(root);
    const file = path.join(directory(root), ref.sha256);
    await rm(file);
    await promisify(execFile)('mkfifo', [file]);
    // Use a killable child: removing O_NONBLOCK must fail this regression instead
    // of leaving a blocked libuv open in the test process indefinitely.
    const script = `
      const { Harness } = await import('./src/harness.ts');
      const { FakeRuntime, msg } = await import('./test/fakes.ts');
      const harness = new Harness({ runtime: new FakeRuntime(), attachmentRoot: process.argv[1] });
      const ref = JSON.parse(process.argv[2]);
      try {
        await harness.accept({ ...msg('FIFO'), attachments: [ref] });
        throw Error('FIFO was incorrectly accepted');
      } catch (error) {
        if (!String(error.message).includes('Attachment size mismatch')) throw error;
        if (harness.pendingInputs().length) throw Error('FIFO entered inbox');
      }
    `;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, root, JSON.stringify(ref)], {
      cwd: process.cwd(), timeout: 3000, killSignal: 'SIGKILL',
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('tampered references, wrong bytes and symlinks fail closed at load/replay', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'attachments-'));
  try {
    const ref = await fixture(root);
    await writeFile(path.join(directory(root), ref.sha256), Buffer.alloc(png.length));
    await assert.rejects(loadAttachments(root, sessionKey, [ref]), /integrity/);
    await assert.rejects(loadAttachments(root, sessionKey, [{ ...ref, sha256: '../escape' }]), /Invalid/);
    await rm(path.join(directory(root), ref.sha256));
    await symlink('/etc/passwd', path.join(directory(root), ref.sha256));
    await assert.rejects(loadAttachments(root, sessionKey, [ref]));
  } finally { await rm(root, { recursive: true, force: true }); }
});
