import { test } from "node:test";
import assert from "node:assert/strict";
import { PiSession } from "../src/runtime/pi.js";
import { NativeTurnEndedError, PreDeliveryError } from "../src/runtime/pre-delivery-error.js";

for (const mode of ["steer", "followUp"] as const) {
  test(`${mode}: sweep removes only owned identities even for identical text`, async () => {
    const foreign = { text: "same" };
    const queue = [foreign];
    const session = {
      isStreaming: true,
      model: { input: ["text"] },
      removeQueuedInput(handle: object) { const i = queue.indexOf(handle as typeof foreign); if (i < 0) return false; queue.splice(i, 1); return true; },
      async steer(text: string, _images: unknown, options: { onQueued(handle: object): void }) { const h = { text }; queue.push(h); options.onQueued(h); return "queued" as const; },
      async followUp(text: string, _images: unknown, options: { onQueued(handle: object): void }) { return this.steer(text, _images, options); },
    };
    const pi = new PiSession(session as never, {} as never, {});
    (pi as any).turn = { aborted: false, nativeStarted: true };
    await pi[mode]("same");
    session.isStreaming = false;
    (pi as any).sweepUndelivered();
    assert.deepEqual(queue, [foreign]);
    assert.deepEqual(pi.takeUndeliveredInputs(), ["same"]);
  });

  test(`${mode}: enqueue after run ended removes only the late identity`, async () => {
    const foreign = { text: "same" }, queue = [foreign];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const session = {
      isStreaming: true, model: { input: ["text"] },
      removeQueuedInput(handle: object) { const i = queue.indexOf(handle as typeof foreign); if (i < 0) return false; queue.splice(i, 1); return true; },
      async steer(text: string, _images: unknown, options: { onQueued(handle: object): void }) { await gate; const h = { text }; queue.push(h); options.onQueued(h); return "queued" as const; },
      async followUp(text: string, images: unknown, options: { onQueued(handle: object): void }) { return this.steer(text, images, options); },
    };
    const pi = new PiSession(session as never, {} as never, {});
    const turn = { aborted: false, nativeStarted: true, nativeEnded: false };
    (pi as any).turn = turn;
    const pending = pi[mode]("same");
    turn.nativeEnded = true; session.isStreaming = false;
    (pi as any).sweepUndelivered();
    release();
    await assert.rejects(pending, NativeTurnEndedError);
    assert.deepEqual(queue, [foreign]);
    assert.deepEqual(pi.takeUndeliveredInputs(), []);
  });
}

test("missing SDK identity API rejects before native delivery", async () => {
  let called = false;
  const session = { isStreaming: true, model: { input: ["text"] }, async steer() { called = true; return "queued"; } };
  const pi = new PiSession(session as never, {} as never, {});
  await assert.rejects(pi.steer("x"), PreDeliveryError);
  assert.equal(called, false);
});
