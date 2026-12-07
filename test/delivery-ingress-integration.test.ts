import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Harness } from '../src/harness.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';
import type { PromptImage } from '../src/types.js';

const sessionKey = 'mem:room1';
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const expectedImage = { type: 'image', mimeType: 'image/png', data: png.toString('base64') };

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), 'timed out waiting for the running prompt');
}

for (const { mode, busyMode } of [
  { mode: 'steer', busyMode: 'queue' },
  { mode: 'followUp', busyMode: 'steer' },
  { mode: 'idle', busyMode: 'steer' },
] as const) {
  test(`Harness ingress: ${mode} overrides ${busyMode} while busy, with image`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'hayate-ingress-'));
    try {
      const digest = createHash('sha256').update(png).digest('hex');
      const dir = path.join(root, createHash('sha256').update(sessionKey).digest('hex'));
      await mkdir(dir);
      await writeFile(path.join(dir, digest), png);
      const ref = { sessionKey, sha256: digest, size: png.length, name: 'image.png' };
      const runtime = new FakeRuntime();
      const harness = new Harness({ runtime, attachmentRoot: root, busyMode, log: () => {} });
      harness.addChannel(new MemoryChannel());
      await harness.sessionFor(sessionKey);
      const session = runtime.sessions.get(sessionKey)!;
      const deliveries: Array<{ mode: string; text: string; images?: PromptImage[] }> = [];
      session.steer = async (text, images) => { deliveries.push({ mode: 'steer', text, images }); };
      session.followUp = async (text, images) => { deliveries.push({ mode: 'followUp', text, images }); return 'queued'; };
      const release = session.hold();
      try {
        await harness.submit(msg('running'));
        await waitFor(() => session.prompts.length === 1);
        await harness.submit({ ...msg('inspect'), id: `ingress-${mode}`, deliveryMode: mode, attachments: [ref] });
        assert.equal(session.prompts.length, 1, 'no second prompt while busy');
        assert.equal(session.aborted, 0, 'running prompt was not interrupted');
        if (mode === 'idle') {
          assert.deepEqual(deliveries, [], 'idle does not steer or follow up');
        } else {
          assert.equal(deliveries.length, 1);
          assert.equal(deliveries[0].mode, mode);
          assert.match(deliveries[0].text, /inspect/);
          assert.deepEqual(deliveries[0].images, [expectedImage]);
        }
      } finally {
        release();
        await harness.drained();
      }
      if (mode === 'idle') {
        assert.equal(session.prompts.length, 2, 'idle input starts after the current turn');
        assert.match(session.prompts[1], /inspect/);
        assert.deepEqual(session.options[1].images, [expectedImage]);
        assert.deepEqual(deliveries, []);
      } else {
        assert.equal(session.prompts.length, 1, 'explicit native delivery was not replayed as a new turn');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
