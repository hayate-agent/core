import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";

test("restored topic intent is released and checkpointed without replaying the labeler", async () => {
  let labels = 0;
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { labels++; return ["unsafe"]; } });
  let checkpointed = false;
  harness.onStateChange = async () => {
    const pending = harness.pendingInputs()[0];
    if (pending && !pending.topicPending && Array.isArray(pending.outputTags)) {
      assert.equal(runtime.opened.length, 0, "checkpoint precedes inference");
      checkpointed = true;
    }
  };
  harness.restorePending([{ source: "channel", sessionKey: "main", text: "resume after crash",
    topicPending: { attempts: 0, nextAt: 0, inFlight: true } }]);
  harness.releaseRestored();
  for (let i = 0; i < 100 && !runtime.opened.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(labels, 0);
  assert.equal(checkpointed, true);
  assert.equal(runtime.opened.length, 1);
  await harness.stop(1000, 1000);
});

test("persisted restart fallback survives another crash without calling the labeler", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "topic-fallback-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "inbox.json");
  let labels = 0;
  let saved = false;
  const firstRuntime = new FakeRuntime();
  const first = new Harness({ runtime: firstRuntime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { labels++; return ["unsafe"]; } });
  first.onStateChange = async () => {
    const pending = first.pendingInputs();
    if (pending[0] && !pending[0].topicPending && Array.isArray(pending[0].outputTags)) {
      await writeFile(file, JSON.stringify(pending));
      saved = true;
      throw Error("interrupted after save");
    }
  };
  first.restorePending([{ source: "channel", sessionKey: "main", text: "restart twice",
    topicPending: { attempts: 0, nextAt: 0, inFlight: true } }]);
  first.releaseRestored();
  for (let i = 0; i < 100 && !saved; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(saved, true);
  assert.equal(firstRuntime.opened.length, 0);
  await first.stop(1000, 1000);

  const secondRuntime = new FakeRuntime();
  const second = new Harness({ runtime: secondRuntime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { labels++; return ["unsafe"]; } });
  second.restorePending(JSON.parse(await readFile(file, "utf8")));
  second.releaseRestored();
  for (let i = 0; i < 100 && !secondRuntime.opened.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(labels, 0);
  assert.equal(secondRuntime.opened.length, 1);
  await second.stop(1000, 1000);
});

test("a rejected labeler is not retried and fallback is saved before inference", async () => {
  let calls = 0, fallbackSaved = false;
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; throw Error("provider failed"); } });
  harness.onStateChange = async () => {
    const pending = harness.pendingInputs()[0];
    if (pending && !pending.topicPending && Array.isArray(pending.outputTags)) {
      assert.equal(runtime.opened.length, 0);
      fallbackSaved = true;
    }
  };
  harness.state("main").queue.push({ source: "channel", sessionKey: "main", text: "label failure",
    topicPending: { attempts: 0, nextAt: 0 } });
  await (harness as any).pump(harness.state("main"));
  for (let i = 0; i < 100 && !runtime.opened.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  assert.equal(fallbackSaved, true);
  assert.equal(runtime.opened.length, 1);
  await harness.stop(1000, 1000);
});

test("fallback save failure holds inference until the saved decision is retried", async () => {
  let labels = 0, failFallback = true, fallbackSaved = false;
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { labels++; throw Error("provider failed"); } });
  harness.onStateChange = async () => {
    const pending = harness.pendingInputs()[0];
    if (pending && !pending.topicPending && Array.isArray(pending.outputTags)) {
      if (failFallback) throw Error("save failed");
      fallbackSaved = true;
    }
  };
  harness.state("main").queue.push({ source: "channel", sessionKey: "main", text: "save fallback",
    topicPending: { attempts: 0, nextAt: 0 } });
  await (harness as any).pump(harness.state("main"));
  assert.equal(labels, 1);
  assert.equal(runtime.opened.length, 0);
  failFallback = false;
  await (harness as any).persistQueued();
  for (let i = 0; i < 100 && !runtime.opened.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fallbackSaved, true);
  assert.equal(labels, 1);
  assert.equal(runtime.opened.length, 1);
  await harness.stop(1000, 1000);
});

test("a crash after an uncertain intent save never dispatches the labeler after restart", async () => {
  let labels = 0;
  let persisted: ReturnType<Harness["pendingInputs"]> = [];
  const firstRuntime = new FakeRuntime();
  const first = new Harness({ runtime: firstRuntime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { labels++; return ["unsafe"]; } });
  first.onStateChange = async () => {
    const pending = first.pendingInputs();
    if (pending[0]?.topicPending?.inFlight) {
      persisted = structuredClone(pending);
      throw Error("save committed but acknowledgement lost");
    }
  };
  first.state("main").queue.push({ source: "channel", sessionKey: "main", text: "uncertain intent save",
    topicPending: { attempts: 0, nextAt: 0 } });
  await (first as any).pump(first.state("main"));
  assert.equal(persisted[0]?.topicPending?.inFlight, true);
  assert.equal(labels, 0);
  assert.equal(firstRuntime.opened.length, 0);

  const secondRuntime = new FakeRuntime();
  const second = new Harness({ runtime: secondRuntime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { labels++; return ["unsafe"]; } });
  let checkpointed = false;
  second.onStateChange = async () => {
    const pending = second.pendingInputs()[0];
    if (pending && !pending.topicPending) {
      assert.equal(secondRuntime.opened.length, 0);
      checkpointed = true;
    }
  };
  second.restorePending(persisted);
  second.releaseRestored();
  for (let i = 0; i < 100 && !secondRuntime.opened.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(labels, 0);
  assert.equal(checkpointed, true);
  assert.equal(secondRuntime.opened.length, 1);
  await first.stop(1000, 1000);
  await second.stop(1000, 1000);
});

test("restart during an outstanding labeler call uses persisted intent without a second call", async () => {
  let calls = 0;
  let persisted: ReturnType<Harness["pendingInputs"]> = [];
  let release!: (labels: string[]) => void;
  const running = new Promise<string[]>(resolve => { release = resolve; });
  const firstRuntime = new FakeRuntime();
  const first = new Harness({ runtime: firstRuntime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return running; } });
  first.onStateChange = async () => { persisted = structuredClone(first.pendingInputs()); };
  first.state("main").queue.push({ source: "channel", sessionKey: "main", text: "interrupted labeler",
    topicPending: { attempts: 0, nextAt: 0 } });
  const firstPump = (first as any).pump(first.state("main"));
  for (let i = 0; i < 100 && calls === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  assert.equal(persisted[0]?.topicPending?.inFlight, true);
  assert.equal(firstRuntime.opened.length, 0);

  const secondRuntime = new FakeRuntime();
  const second = new Harness({ runtime: secondRuntime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; return ["unsafe"]; } });
  let checkpointed = false;
  second.onStateChange = async () => {
    const pending = second.pendingInputs()[0];
    if (!checkpointed && pending && !pending.topicPending) {
      assert.equal(secondRuntime.opened.length, 0);
      checkpointed = true;
    }
  };
  second.restorePending(persisted);
  second.releaseRestored();
  for (let i = 0; i < 100 && !secondRuntime.opened.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  assert.equal(checkpointed, true);
  assert.equal(secondRuntime.opened.length, 1);
  release(["finished"]);
  await firstPump;
  await first.stop(1000, 1000);
  await second.stop(1000, 1000);
});

test("a failed topic intent save retries without dispatching until persistence succeeds", async () => {
  let calls = 0, saves = 0;
  let saved: ReturnType<Harness["pendingInputs"]> = [];
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue",
    topicLabeler: async () => { calls++; assert.equal(saved[0]?.topicPending?.inFlight, true); return ["topic"]; } });
  harness.onStateChange = async () => {
    saves++;
    if (saves === 1) throw Error("intent save unavailable");
    saved = structuredClone(harness.pendingInputs());
  };
  const input = { source: "channel" as const, sessionKey: "main", text: "label this", topicPending: { attempts: 0, nextAt: 0 } };
  harness.state("main").queue.push(input);
  await (harness as any).pump(harness.state("main"));
  assert.equal(calls, 0, "failed save must block the labeler");
  await (harness as any).pump(harness.state("main"));
  assert.equal(calls, 1, "an in-process retry should make progress after persistence recovers");
  await harness.stop(1000, 1000);
});
