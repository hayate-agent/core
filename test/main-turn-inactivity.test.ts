import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await sleep(5);
  assert.ok(predicate(), "timed out waiting for fixture");
}

for (const dispatch of [false, true]) test(`silence diagnostic: ${dispatch ? "dispatch excluded" : "main only, durable and once"}`, async () => {
  const runtime = new FakeRuntime(() => "done");
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", mainTurnInactivityMs: 40, mainTurnStallAbortMs: 0, log: () => {} });
  const channel = new MemoryChannel(); harness.addChannel(channel);
  const key = dispatch ? "dispatch:fixture:token" : "mem:room1";
  const session = await harness.sessionFor(key) as import("./fakes.js").FakeSession;
  const release = session.hold();
  let savedDiagnostic = false;
  let persistedBeforeSend = false;
  harness.onStateChange = async () => { if (harness.snapshotSessions().some(s => s.key === key && s.inactivityDiagnostic)) savedDiagnostic = true; };
  const send = channel.send.bind(channel);
  channel.send = async (...args) => { if (args[1].includes("Suspected inactivity")) persistedBeforeSend = savedDiagnostic; await send(...args); };
  try {
    await harness.submit({ ...msg("work", undefined, key), id: "turn-1" });
    await until(() => session.prompts.length === 1);
    if (!dispatch) {
      await until(() => channel.texts().some(t => t.includes("Suspected inactivity")));
      assert.equal(persistedBeforeSend, true);
      assert.equal(harness.snapshotSessions().find(s => s.key === key)?.inactivityDiagnostic?.turnId, "turn-1");
      assert.equal(harness.state(key).running, true);
      assert.equal(session.aborted, 0);
      session.options[0]?.onEvent?.({ type: "text", delta: "still working" });
    }
    await sleep(120);
    assert.equal(channel.texts().filter(t => t.includes("Suspected inactivity")).length, dispatch ? 0 : 1);
    assert.equal(session.prompts.length, 1);
    release(); await harness.drained();
    await sleep(80);
    assert.equal(channel.texts().filter(t => t.includes("Suspected inactivity")).length, dispatch ? 0 : 1);
  } finally { release(); await harness.stop(1000); }
});

test("progress postpones suspicion and persisted diagnostics restore", async () => {
  const runtime = new FakeRuntime(() => "done");
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", mainTurnInactivityMs: 150, mainTurnStallAbortMs: 0, log: () => {} });
  const channel = new MemoryChannel(); harness.addChannel(channel);
  const session = await harness.sessionFor("mem:room1") as import("./fakes.js").FakeSession;
  const release = session.hold();
  try {
    await harness.submit({ ...msg("work"), id: "turn-progress" });
    await until(() => session.prompts.length === 1);
    await sleep(100);
    session.options[0]?.onEvent?.({ type: "text", delta: "progress" });
    await sleep(80);
    assert.equal(channel.texts().some(t => t.includes("Suspected inactivity")), false);
    await until(() => channel.texts().some(t => t.includes("Suspected inactivity")));
    const restored = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {} });
    restored.restoreSessions(harness.snapshotSessions());
    assert.deepEqual(restored.state("mem:room1").inactivityDiagnostic, harness.state("mem:room1").inactivityDiagnostic);
    await restored.stop(1000);
  } finally { release(); await harness.drained(); await harness.stop(1000); }
});

test("diagnostic without a delivery address is visible after restore", async () => {
  const runtime = new FakeRuntime(() => "done");
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", mainTurnInactivityMs: 40, mainTurnStallAbortMs: 0, log: () => {} });
  const session = await harness.sessionFor("no-address") as import("./fakes.js").FakeSession;
  const release = session.hold();
  let persisted: ReturnType<Harness["snapshotSessions"]> = [];
  harness.onStateChange = async () => { persisted = harness.snapshotSessions(); };
  try {
    await harness.submit({ sessionKey: "no-address", text: "work", source: "api", id: "no-address-turn" });
    await until(() => !!persisted.find(s => s.key === "no-address")?.inactivityDiagnostic);
    assert.equal(harness.outboxEntries().length, 0);
    const restored = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, busyMode: "queue", log: () => {} });
    restored.restoreSessions(persisted);
    assert.deepEqual(restored.observeSession("no-address")?.inactivityDiagnostic,
      { observedAt: persisted.find(s => s.key === "no-address")!.inactivityDiagnostic!.observedAt });
    await restored.stop(1000);
    assert.equal(session.aborted, 0);
  } finally { release(); await harness.drained(); await harness.stop(1000); }
});

test("settled turn clears its timer", async () => {
  const runtime = new FakeRuntime(() => "done");
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", mainTurnInactivityMs: 40, mainTurnStallAbortMs: 0, log: () => {} });
  const channel = new MemoryChannel(); harness.addChannel(channel);
  try {
    await harness.submit({ ...msg("quick"), id: "quick" }); await harness.drained(); await sleep(100);
    assert.equal(channel.texts().some(t => t.includes("Suspected inactivity")), false);
    assert.equal(harness.snapshotSessions().some(s => !!s.inactivityDiagnostic), false);
  } finally { await harness.stop(1000); }
});

test("a main turn that stays silent after the diagnostic is aborted automatically; progress re-arms the abort", async () => {
  const runtime = new FakeRuntime(() => "done");
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", mainTurnInactivityMs: 40, mainTurnStallAbortMs: 120, log: () => {} });
  const channel = new MemoryChannel(); harness.addChannel(channel);
  const session = await harness.sessionFor("mem:room1") as import("./fakes.js").FakeSession;
  const release = session.hold();
  try {
    await harness.submit({ ...msg("work"), id: "turn-stall" });
    await until(() => session.prompts.length === 1);
    await until(() => channel.texts().some(t => t.includes("Suspected inactivity")));
    await sleep(70);
    session.options[0]?.onEvent?.({ type: "text", delta: "alive" }); // progress re-arms the abort timer
    await sleep(70);
    assert.equal(session.aborted, 0, "progress postponed the abort");
    await until(() => session.aborted > 0);
    assert.equal(session.prompts.length, 1, "abort never replays the prompt itself");
  } finally { release(); await harness.stop(1000); }
});
