import assert from "node:assert/strict";
import { test } from "node:test";
import { ConversationTranscript } from "../src/channels/transcript.js";
import { heavy } from "./heavy.js";

for (const count of [1, 23, 160000]) {
  test(`public transcript render preserves all ${count} non-assistant lines`, count >= 160000 ? heavy() : {}, () => {
    const transcript = new ConversationTranscript();
    const text = Array.from({ length: count }, (_, i) => `row-${i}`).join("\n");
    transcript.setEntries([{ kind: "user", text }], false);
    const lines = transcript.render(80);
    assert.equal(lines.length, count);
    assert.equal(lines[0], "❯ row-0".padEnd(80));
    for (let i = 1; i < count; i++) assert.equal(lines[i], `  row-${i}`.padEnd(80));
    transcript.invalidate();
    assert.deepEqual(transcript.render(80), lines);
  });
}

test("row separators, empty history and zero-width behavior are unchanged", () => {
  const transcript = new ConversationTranscript();
  assert.deepEqual(transcript.render(80), []);
  transcript.setEntries([{ kind: "user", text: "a\nb" }, { kind: "user", text: "c" }], false);
  assert.deepEqual(transcript.render(80), ["❯ a".padEnd(80), "  b".padEnd(80), "", "❯ c".padEnd(80)]);
  assert.deepEqual(transcript.render(0), []);
});
