import { test } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";
import { isModelRefusal, ModelRefusalError } from "../src/model-refusal.js";

function fixture(refuseTurns: number) {
  let now = 1_000_000, turns = 0;
  const runtime = new FakeRuntime(() => {
    turns++;
    if (turns <= refuseTurns) throw new ModelRefusalError("claude refusal (cyber)");
    return "Zertifikat auf STA ersetzt.";
  });
  const h = new Harness({ runtime, now: () => now, tickMs: 60_000,
    completionCheck: async () => ({ state: "continue", next: "Replace the expiring certificate on STA/QA" }) });
  const ch = new MemoryChannel(); h.addChannel(ch); h.onStateChange = async () => {};
  const run = async () => {
    await h.submit(msg("Tausche das Zertifikat auf STA und QA")); await h.drained();
    for (let i = 0; i < 40; i++) { now += 10 * 60_000; await h.tick(); await h.drained(); }
  };
  const prompts = () => [...runtime.sessions.values()].flatMap(s => s.options.map((o, i) => ({ text: s.prompts[i], instructions: o.instructions ?? "" })));
  return { h, ch, run, prompts, turns: () => turns };
}

test("provider refusal: one clean re-ask with the refusal visible, then exactly one notice and no further resend", async () => {
  const f = fixture(Infinity);
  try {
    await f.run();
    assert.equal(f.turns(), 2, "a refusal must not be resent identically until the repetition budget is exhausted");
    const [first, second] = f.prompts();
    assert.doesNotMatch(first.instructions, /content filter/);
    assert.match(second.instructions, /content filter/);
    assert.match(second.instructions, /claude refusal \(cyber\)/);
    assert.match(second.instructions, /Re-issue the request at most ONCE, cleanly/);
    assert.match(second.instructions, /does not change the task's authority/);
    assert.doesNotMatch(second.instructions, /authorized operations work|false positive/i, "the hint must not manufacture authorization");
    const notices = f.ch.texts().filter(t => /content filter|Inhaltsfilter/.test(t));
    assert.equal(notices.length, 1, f.ch.texts().join("\n"));
    assert.equal(f.ch.texts().filter(t => /refusal/.test(t)).length, 1, "the automatic retry posts no second raw refusal");
    const task = f.h.state("mem:room1").task!;
    assert.equal(task.state, "blocked");
    assert.equal(task.termination, "productive_budget_exhausted");
    assert.ok(f.h.hasBudgetHeldTask("mem:room1", task.id), "operator 'continue' remains the resume path");
  } finally { await f.h.stop(0); }
});

test("provider refusal: a successful clean re-ask clears the refusal state", async () => {
  const f = fixture(1);
  try {
    await f.run();
    const task = f.h.state("mem:room1").task!;
    assert.equal(task.refusal, undefined);
    assert.equal(f.ch.texts().filter(t => /content filter|Inhaltsfilter/.test(t)).length, 0);
    assert.ok(f.turns() >= 2);
    const last = f.prompts().at(-1)!;
    assert.doesNotMatch(last.instructions, /content filter/, "guidance is not repeated after the refusal cleared");
  } finally { await f.h.stop(0); }
});

test("refusal classification never treats transport errors as refusals", () => {
  assert.equal(isModelRefusal({ stopReason: "error", rawStopReason: "refusal", errorMessage: "x" }), true);
  assert.equal(isModelRefusal({ stopReason: "error", errorMessage: "claude refusal (cyber)" }), true);
  assert.equal(isModelRefusal({ stopReason: "error", errorMessage: "The model refused to complete the request" }), true);
  assert.equal(isModelRefusal({ stopReason: "error", errorMessage: "connection refused" }), false);
  assert.equal(isModelRefusal({ stopReason: "error", errorMessage: "503 overloaded" }), false);
  assert.equal(isModelRefusal({ stopReason: "stop", rawStopReason: "refusal" }), false);
});
