import { test } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "../src/harness.js";
import { boundedEvidence } from "../src/completion-budget.js";
import { exactToolDigest, toTurnEvent } from "../src/runtime/pi.js";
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

test("tool evidence marks content blocks beyond its block bound", async () => {
  const { toolEvidence } = await import("../src/runtime/pi.js");
  const content = Array.from({ length: 40 }, (_, i) => ({ type: "text", text: `block ${i}` }));
  const out = toolEvidence({ content })!;
  assert.match(out, /block 31/); assert.doesNotMatch(out, /block 32\b/);
  assert.match(out, /host omitted 8 later content blocks/);
});

test("PI tool updates expose progress without partial result or arguments", () => {
  const event = toTurnEvent({ type: "tool_execution_update", toolName: "bash", toolCallId: "call-1", args: { secret: "private" }, partialResult: { content: "private" } } as any);
  assert.deepEqual(event, { type: "tool_progress", name: "bash", callId: "call-1" });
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

/** Real PI event mapping: start carries the complete arguments, end the complete result. */
const piTool = (emit: ((event: any) => void) | undefined, id: string, args: unknown, text: string) => {
  emit?.(toTurnEvent({ type: "tool_execution_start", toolName: "plugin_operator_rules", toolCallId: id, args } as any));
  emit?.(toTurnEvent({ type: "tool_execution_end", toolName: "plugin_operator_rules", toolCallId: id, result: { content: [{ type: "text", text }] }, isError: false } as any));
};
async function readBackLoop(result: (turn: number) => { args: unknown; text: string }) {
  let turns = 0, h!: Harness;
  const seen: string[] = [];
  const runtime = new FakeRuntime(() => {
    turns++;
    const { args, text } = result(turns);
    piTool(runtime.sessions.get("mem:room1")!.options.at(-1)!.onEvent, `call-${turns}`, args, text);
    h.planContinuation("mem:room1", { state: "completed" });
    return turns === 1 ? "Rule saved." : "NO_REPLY";
  });
  h = new Harness({ runtime, tickMs: 60000, completionCheck: async input => {
    seen.push(JSON.stringify(input.completionContext?.tools ?? []));
    // A stubborn assessor: always wants yet another read-back (bounded by the task budget).
    return turns >= 6 ? { state: "completed" } : { state: "continue", next: "Read the rule book back once more" };
  } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  try {
    await h.submit(msg("Save the runbook rule")); await h.drained();
    return { turns, seen, task: h.state("mem:room1").task };
  } finally { await h.stop(1000); }
}

test("the assessor sees the tail of a long tool result; an identical silent re-read stops after one recheck", async () => {
  const { turns, seen, task } = await readBackLoop(() => ({ args: { action: "list" }, text: book }));
  assert.match(seen[0]!, /runbooks-in-notion/, "the saved record (beyond 1000 chars) reaches the assessor");
  assert.equal(turns, 3, "one admitted recheck, then the identical silent re-read stops");
  assert.equal(task?.supervisorDecision?.silentCompletionRecheck, "exhausted");
});

test("different arguments or a different result tail are not an identical re-read", async () => {
  for (const variant of [
    (turn: number) => ({ args: { action: "set", key: `rule-${turn}`, text: "x" }, text: "ok" }),
    (turn: number) => ({ args: { action: "list" }, text: `${"y".repeat(5000)}${turn}` }),
  ]) {
    const { turns, task } = await readBackLoop(variant);
    assert.equal(turns, 6, "distinct calls/results keep the ordinary productive path");
    assert.notEqual(task?.supervisorDecision?.silentCompletionRecheck, "exhausted");
  }
});

test("exact tool digests are complete, order-independent and fail closed on accessors", () => {
  assert.equal(exactToolDigest({ a: 1, b: "x" }), exactToolDigest({ b: "x", a: 1 }));
  assert.notEqual(exactToolDigest({ t: `${"z".repeat(5000)}1` }), exactToolDigest({ t: `${"z".repeat(5000)}2` }));
  assert.equal(exactToolDigest({ get secret() { return 1; } }), undefined);
  for (const opaque of [new Map([["a", 1]]), new Date(0), Buffer.from("x"), new (class State { private v = 1; })()])
    assert.equal(exactToolDigest({ r: opaque }), undefined, "non-plain state is not provably identical");
  assert.ok(exactToolDigest(Object.assign(Object.create(null), { a: [1, { b: null }] })));
  const hidden = Object.defineProperty({ a: 1 }, "h", { value: 2, enumerable: false });
  const extra: any = [1]; extra.note = "x";
  for (const odd of [hidden, { [Symbol("s")]: 1, a: 1 }, extra, { n: NaN }, { n: Infinity }])
    assert.equal(exactToolDigest(odd), undefined, "state outside the hashed keys fails closed");
  assert.ok(exactToolDigest([1, "a", { b: [] }]));
  assert.equal(exactToolDigest({ r: new Array(10_000_000) }), undefined, "a huge sparse array is rejected before key allocation");
  const cyclic: any = {}; cyclic.self = cyclic;
  assert.equal(exactToolDigest(cyclic), undefined);
  const event = toTurnEvent({ type: "tool_execution_end", toolName: "x", result: { a: 1 }, isError: false } as any)!;
  assert.equal(Object.keys(event).includes("fingerprint"), false, "fingerprint stays off serialized events");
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
