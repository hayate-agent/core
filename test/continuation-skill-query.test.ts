import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness, NO_REPLY } from "../src/harness.js";
import { continuationRequest } from "../src/continuation-provenance.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

// Live (Raiden, 2026-12-11): every host continuation re-ran skill matching on its fixed authority boilerplate
// ("new human message", "model-generated proposal") and injected unrelated 21st/Fritz skills into 467 auto turns
// (4.8 MB of context in three days). Continuations match only their recorded next step; operator turns are unchanged.
test("host continuations match skills on the recorded next step, not on the boilerplate", async () => {
  let turns = 0, h!: Harness;
  const runtime = new FakeRuntime(() => {
    turns++;
    h.planContinuation("mem:room1", turns < 2 ? { state: "continue", next: "Check the CI run of PR 12" } : { state: "completed" });
    return turns < 2 ? NO_REPLY : "Done";
  });
  h = new Harness({ runtime, tickMs: 60000, completionCheck: async () => turns < 2 ? { state: "continue", next: "Check the CI run of PR 12" } : { state: "completed" } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  try {
    await h.submit(msg("Merge PR 12 when CI is green")); await h.drained();
    const options = runtime.sessions.get("mem:room1")!.options;
    assert.equal(turns, 2);
    assert.equal(options[0]!.skillQuery, undefined, "operator turn matches its own prompt");
    assert.equal(options[1]!.skillQuery, "Check the CI run of PR 12", "continuation matches only its next step");
  } finally { await h.stop(0); }
});

test("continuation boilerplate itself contains words that falsely matched skill descriptions", () => {
  // Guard for the premise: the fixed text is long and generic, so matching it is meaningless.
  assert.match(continuationRequest("x", "y"), /NEW HUMAN MESSAGE/);
  assert.ok(continuationRequest("x", "y").length > 1500);
});
