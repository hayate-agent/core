import test from "node:test";
import assert from "node:assert/strict";
import { RepeatSuppressor, timestamped } from "../src/log-format.js";

test("service log lines carry an ISO timestamp on every physical line", () => {
  const at = Date.UTC(2026, 11, 11, 7, 5, 3, 120);
  assert.equal(timestamped("ready", at), "2026-12-11T07:05:03.120Z ready");
  assert.equal(timestamped("a\nb", at), "2026-12-11T07:05:03.120Z a\n2026-12-11T07:05:03.120Z b");
});

test("identical repeats are collapsed per window and summarised once", () => {
  let now = 0;
  const s = new RepeatSuppressor(60_000, () => now);
  assert.deepEqual(s.admit("reply delivery failed"), ["reply delivery failed"]);
  for (let i = 0; i < 500; i++) { now += 100; assert.deepEqual(s.admit("reply delivery failed"), []); }
  assert.deepEqual(s.admit("other"), ["other"], "different messages are never suppressed by another");
  now += 60_000;
  assert.deepEqual(s.admit("reply delivery failed"), ["(previous message repeated 500 more times) reply delivery failed"]);
  now += 60_000;
  assert.deepEqual(s.admit("reply delivery failed"), ["reply delivery failed"]);
});

test("a suppressed count is reported after its window even if the message never returns", () => {
  let now = 0;
  const s = new RepeatSuppressor(60_000, () => now);
  s.admit("burst"); for (let i = 0; i < 7; i++) s.admit("burst");
  assert.deepEqual(s.flush(), [], "window still open");
  now += 60_000;
  assert.deepEqual(s.flush(), ["(previous message repeated 7 more times) burst"]);
  assert.deepEqual(s.flush(), [], "reported once");
});

test("memory is bounded and evicted entries still report their suppressed count", () => {
  const s = new RepeatSuppressor(60_000, () => 0, 4);
  s.admit("m0"); s.admit("m0"); s.admit("m0");
  for (let i = 1; i <= 3; i++) assert.deepEqual(s.admit(`m${i}`), [`m${i}`]);
  const evicted = s.admit("m4");
  assert.deepEqual(evicted, ["(previous message repeated 2 more times) m0", "m4"]);
});
