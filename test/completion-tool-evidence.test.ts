import { test } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "../src/harness.js";
import { boundedEvidence } from "../src/completion-budget.js";
import { toTurnEvent } from "../src/runtime/pi.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

// Peter 2026-12-01: a saved rule sat at char 1173 of a 1630-char rule book; the assessor saw only the
// first 1000 chars, judged the save unproven and scheduled six identical silent read-backs (6× NO_REPLY).
const book = JSON.stringify({ version: 1, revision: 2, rules: [
  { key: "peter-receipts-language", text: "Peter receipts must always be in English.", source: { text: "x".repeat(1100) } },
  { key: "runbooks-in-notion", text: "Runbooks gehören nach Notion, nicht in ein Git Repo.", revision: 2 }] });

test("bounded tool evidence keeps head and tail with an explicit omission marker", () => {
  assert.equal(boundedEvidence("short", 100), "short");
  const out = boundedEvidence(book, 600);
  assert.ok(out.length <= 600);
  assert.ok(out.startsWith('{"version":1'));
  assert.match(out, /runbooks-in-notion/, "the newest record at the end stays visible");
  assert.match(out, new RegExp(`host omitted \\d+ of ${book.length} chars`));
  const emoji = "😀".repeat(500), cut = boundedEvidence(emoji, 301);
  assert.doesNotMatch(cut, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "never splits a surrogate pair");
});

test("PI tool events expose the result text (not getters) as bounded assessor evidence", () => {
  let inspected = false;
  const result = { content: [{ type: "text", text: book }], get details() { inspected = true; return {}; } };
  const event = toTurnEvent({ type: "tool_execution_end", toolName: "plugin_operator_rules", result, isError: false } as any)!;
  if (event.type !== "tool") throw Error("wrong event");
  assert.match(event.evidence!, /runbooks-in-notion/);
  assert.equal(event.evidence, book, "a result within the bound is passed whole, not as a JSON-escaped detail prefix");
  assert.equal(inspected, false);
  assert.equal(Object.keys(event).includes("evidence"), false, "evidence stays off serialized progress events");
});

test("the assessor sees the tail of a long tool result; an identical silent re-read stops after one recheck", async () => {
  let turns = 0, h!: Harness;
  const seen: string[] = [];
  const ch = new MemoryChannel();
  const runtime = new FakeRuntime(() => {
    turns++;
    const event = runtime.sessions.get("mem:room1")!.options.at(-1)!.onEvent;
    event?.({ type: "tool", phase: "start", name: "plugin_operator_rules" });
    event?.({ type: "tool", phase: "end", name: "plugin_operator_rules", detail: book.slice(0, 2000), evidence: book } as any);
    h.planContinuation("mem:room1", { state: "completed" });
    return turns === 1 ? "Rule saved." : "NO_REPLY";
  });
  h = new Harness({ runtime, tickMs: 60000, completionCheck: async input => {
    seen.push(JSON.stringify(input.completionContext?.tools ?? []));
    // A stubborn assessor: always wants yet another read-back.
    return { state: "continue", next: "Read the rule book back once more" };
  } });
  h.addChannel(ch); h.onStateChange = async () => {};
  try {
    await h.submit(msg("Save the runbook rule")); await h.drained();
    assert.match(seen[0]!, /runbooks-in-notion/, "the saved record (beyond 1000 chars) reaches the assessor");
    assert.ok(turns <= 3, `identical silent read-backs must stop after one recheck, got ${turns} turns`);
    assert.equal(h.state("mem:room1").task?.supervisorDecision?.silentCompletionRecheck, "exhausted");
  } finally { await h.stop(1000); }
});

test("a silent re-read with a NEW result is real verification, not a repeat", async () => {
  let turns = 0, h!: Harness;
  const runtime = new FakeRuntime(() => {
    turns++;
    const event = runtime.sessions.get("mem:room1")!.options.at(-1)!.onEvent;
    event?.({ type: "tool", phase: "start", name: "read" });
    event?.({ type: "tool", phase: "end", name: "read", detail: `revision ${turns}` });
    h.planContinuation("mem:room1", { state: "completed" });
    return "NO_REPLY";
  });
  h = new Harness({ runtime, tickMs: 60000, completionCheck: async () => turns < 4 ? { state: "continue", next: "Verify the next revision" } : { state: "completed" } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  try {
    await h.submit(msg("Repair and verify")); await h.drained();
    assert.equal(turns, 4, "changing evidence keeps the ordinary productive path");
    assert.notEqual(h.state("mem:room1").task?.supervisorDecision?.silentCompletionRecheck, "exhausted");
  } finally { await h.stop(1000); }
});
