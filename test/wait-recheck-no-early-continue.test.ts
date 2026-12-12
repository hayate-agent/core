import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness, NO_REPLY } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

// Live (Raiden, 2026-12-11): a persisted wait recheck that still found the dependency pending proposed waiting again,
// but the supervisor's "continue" verdict queued an immediate Continue turn ~14 s later (146 of 155 wait episodes,
// 1,893 LLM calls in three days). The admitted recheck after an honored wait is the persisted recheck itself:
// an unchanged silent waiting result keeps the registered wait instead of polling.
test("a silent recheck that is still waiting keeps the persisted wait instead of an immediate continue", async () => {
  let turns = 0, now = 1000;
  const starts: number[] = [];
  const runtime = new FakeRuntime((_text, key) => {
    turns++; starts.push(now);
    const event = runtime.sessions.get(key)!.options.at(-1)!.onEvent;
    event?.({ type: "tool", phase: "start", name: "bash", callId: `ci-${turns}` });
    event?.({ type: "tool", phase: "end", name: "bash", callId: `ci-${turns}`, detail: `CI run 722 still running (poll ${turns})` });
    h.planContinuation(key, turns > 4 ? { state: "completed" } : { state: "waiting", next: "Recheck CI run 722", wait: {
      reason: "CI run 722 is still running", retryAfterMs: 300000, deadline: 7_200_000 } });
    return turns > 4 ? "CI green, merged" : NO_REPLY;
  });
  const h = new Harness({ runtime, now: () => now, tickMs: 60000, completionCheck: async () => turns > 4
    ? { state: "completed" } : { state: "continue", next: `Check CI run 722 again (${turns})` } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  try {
    await h.submit(msg("Merge PR 326 when CI is green")); await h.drained();
    assert.equal(turns, 2, "one admitted independent recheck, then the wait is honored");
    for (let i = 0; i < 60 && turns < 5; i++) { now += 30_000; await h.tick(); await h.drained(); }
    assert.equal(turns, 5);
    for (let i = 2; i < starts.length; i++)
      assert.ok(starts[i]! - starts[i - 1]! >= 300_000, `turn ${i + 1} waited for the registered boundary (${starts[i]! - starts[i - 1]!} ms)`);
  } finally { await h.stop(0); }
});

// Live (Raiden, 2026-12-12): a task announced work, then parked on a wait with NO_REPLY across a session
// switch and three rechecks; the operator saw nothing for an hour and could not tell it was still running.
test("a task silently parked on a wait tells the operator it is still running, at most every 30 minutes", async () => {
  let turns = 0, now = 1000;
  const runtime = new FakeRuntime((_text, key) => {
    turns++;
    const event = runtime.sessions.get(key)!.options.at(-1)!.onEvent;
    event?.({ type: "tool", phase: "start", name: "bash", callId: `ci-${turns}` });
    event?.({ type: "tool", phase: "end", name: "bash", callId: `ci-${turns}`, detail: `CI run 722 still running (poll ${turns})` });
    h.planContinuation(key, turns > 6 ? { state: "completed" } : { state: "waiting", next: "Recheck CI run 722", wait: {
      reason: "CI run 722 is still running", retryAfterMs: 600_000, deadline: 7_200_000 } });
    return turns > 6 ? "CI green, merged" : NO_REPLY;
  });
  const h = new Harness({ runtime, now: () => now, tickMs: 60000, completionCheck: async () => turns > 6
    ? { state: "completed" } : { state: "continue", next: `Check CI run 722 again (${turns})` } });
  const channel = new MemoryChannel(); h.addChannel(channel); h.onStateChange = async () => {};
  const notices = () => channel.sent.filter(item => /Still working, currently waiting: CI run 722 is still running/.test(item.text));
  try {
    await h.submit(msg("Merge PR 326 when CI is green")); await h.drained();
    assert.equal(notices().length, 1, "the first silent wait is announced with its reason");
    assert.match(notices()[0]!.text, /Next check around \d\d:\d\dZ/);
    for (let i = 0; i < 80 && turns < 7; i++) { now += 60_000; await h.tick(); await h.drained(); }
    assert.equal(turns, 7);
    const count = notices().length;
    assert.ok(count >= 2 && count <= 3, `rechecks over ~50 minutes announce at most every 30 minutes (${count})`);
    assert.ok(channel.sent.some(item => item.text === "CI green, merged"));
  } finally { await h.stop(0); }
});
