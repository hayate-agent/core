import { test } from "node:test";
import assert from "node:assert/strict";
import { currentTaskLifecycleVerdict, parseTaskLifecycleVerdict, reviewTaskLifecycleProposal, taskLifecycleAuthorizer } from "../src/task-lifecycle-review.js";
import { runtimeReviewer } from "../src/runtime/reviewer.js";
import { validatorRole } from "../src/dispatcher-sequential.js";
import { FakeRuntime } from "./fakes.js";

test("denial reasons are bounded, sanitized, and propagate through the authorizer", async () => {
  const input = { source: "api", text: "request" };
  const authorize = taskLifecycleAuthorizer(() => input, () => true, async () => JSON.stringify({ allowed: false, reason: `Unsupported\nstep\u001b[31m ${"x".repeat(400)}` }));
  const result = await authorize("key", { action: "propose-plan" });
  assert.equal(typeof result, "object");
  if (typeof result === "object") {
    assert.equal(result.reason.length, 300);
    assert.doesNotMatch(result.reason, /[\n\u001b]/);
    assert.match(result.reason, /^Unsupported step/);
  }
  assert.equal(parseTaskLifecycleVerdict('{"allowed":false}'), false);
  assert.equal(parseTaskLifecycleVerdict('{"allowed":false,"reason":"  "}'), false);
  assert.throws(() => parseTaskLifecycleVerdict('{"allowed":true,"reason":"x"}'), /invalid verdict/);
  assert.throws(() => parseTaskLifecycleVerdict('{"allowed":false,"reason":4}'), /invalid verdict/);
});

test("superseded input is not classified as a supervisor rejection", () => {
  const input = { text: "original" };
  for (const allowed of [true, false]) {
    assert.equal(currentTaskLifecycleVerdict(allowed, input, input, "original", input.text), allowed);
    assert.throws(() => currentTaskLifecycleVerdict(allowed, input, { text: "original" }, "original", input.text), /Task or input changed/);
    assert.throws(() => currentTaskLifecycleVerdict(allowed, input, undefined, "original", input.text), /Task or input changed/);
    assert.throws(() => currentTaskLifecycleVerdict(allowed, input, input, "original", "changed"), /Task or input changed/);
  }
});

test("task lifecycle supervisor accepts strict and fenced JSON verdicts", () => {
  assert.equal(parseTaskLifecycleVerdict('{"allowed":true}'), true);
  assert.equal(parseTaskLifecycleVerdict('```json\n{"allowed":true}\n```'), true);
  assert.equal(parseTaskLifecycleVerdict('{"allowed":false}'), false);
});

test("supervisor receives plan as an array and its actual verdict controls acceptance", async () => {
  const plan = [{ id: "diagnose", title: "Ursache eingrenzen", kind: "source-research", status: "done", sourceId: "source", outcome: "Ansicht nicht bestätigt" },
    { id: "resolve", title: "Dashboard sichtbar machen", kind: "work", status: "running", sourceId: "source" }];
  const payload = JSON.stringify({ proposal: { action: "propose-plan", plan } });
  let received: unknown;
  const result = await reviewTaskLifecycleProposal(payload, async prompt => {
    received = JSON.parse(prompt.split("\nDATA: ")[1]);
    return '```json\n{"allowed":true}\n```';
  });
  assert.equal(result, true);
  assert.deepEqual((received as { proposal: { plan: unknown } }).proposal.plan, plan);
  assert.equal(await reviewTaskLifecycleProposal(payload, async () => '{"allowed":false}'), false);
});

test("archived failed proposal retains its exact plan and distinguishes verdict from outage", async () => {
  const sourceId = "014ed9d8-d5e2-49e2-bb5e-3c69a197148a";
  const plan = [
    { id: "diagnose", title: "Ursache der wiederkehrenden Planfehler eingrenzen", kind: "source-research", status: "running", sourceId },
    { id: "repair", title: "Planverarbeitung korrigieren und Regressionstests ausführen", kind: "work", status: "open", sourceId },
  ];
  const payload = JSON.stringify({ proposal: { action: "propose-plan", plan } });
  let received: unknown;
  const review = async (prompt: string) => {
    received = JSON.parse(prompt.slice(prompt.indexOf("\nDATA: ") + 7));
    return '{"allowed":true}';
  };
  assert.equal(await reviewTaskLifecycleProposal(payload, review), true);
  assert.deepEqual((received as { proposal: { plan: unknown } }).proposal.plan, plan);
  assert.equal(await reviewTaskLifecycleProposal(payload, async () => '{"allowed":false}'), false);
  await assert.rejects(reviewTaskLifecycleProposal(payload, async () => { throw Error("provider error"); }), /supervisor unavailable/);
  await assert.rejects(reviewTaskLifecycleProposal(payload, async () => "not JSON"), /supervisor returned invalid JSON/);
});

test("supervisor failures remain distinguishable from a rejection", async () => {
  await assert.rejects(reviewTaskLifecycleProposal("x".repeat(48001), async () => '{"allowed":true}'), /exceeds/);
  await assert.rejects(reviewTaskLifecycleProposal("{}", async () => { throw Error("provider error"); }), /unavailable/);
  await assert.rejects(reviewTaskLifecycleProposal("{}", async (_, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return '{"allowed":true}';
  }, undefined, 5), /timed out/);
});

test("payload limit counts UTF-8 bytes and rejects before invoking the reviewer", async () => {
  let calls = 0;
  const review = async () => { calls++; return '{"allowed":true}'; };
  assert.equal(await reviewTaskLifecycleProposal("ä".repeat(24000), review), true);
  assert.equal(calls, 1);
  await assert.rejects(reviewTaskLifecycleProposal("ä".repeat(24000) + "x", review), /exceeds 48000 bytes/);
  assert.equal(calls, 1);
});

test("pre-aborted requests do not invoke the reviewer", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled before review"));
  let called = false;
  await assert.rejects(reviewTaskLifecycleProposal("{}", async () => { called = true; return '{"allowed":true}'; }, controller.signal), /cancelled before review/);
  assert.equal(called, false);
});

test("timeout and cancellation do not wait for an uncooperative supervisor", async () => {
  let finish!: (value: string) => void;
  const review = () => new Promise<string>(resolve => { finish = resolve; });
  // Keep the event loop alive: AbortSignal.timeout itself uses an unref'ed timer.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(reviewTaskLifecycleProposal("{}", review, undefined, 10), /timed out/);
    finish('{"allowed":true}'); // A late approval cannot change the settled result.
    const controller = new AbortController();
    const pending = reviewTaskLifecycleProposal("{}", review, controller.signal);
    controller.abort(new Error("operator cancelled"));
    await assert.rejects(pending, /operator cancelled/);
    finish('{"allowed":true}');
  } finally { clearTimeout(keepAlive); }
});

test("runtime supervisor backend propagates provider errors separately from a negative verdict", async () => {
  const payload = JSON.stringify({ proposal: { action: "propose-plan", plan: [] } });
  for (const [result, expected] of [["reject", "reject"], ["provider-error", "unavailable"], ["malformed", "invalid"]] as const) {
    const runtime = new FakeRuntime(() => {
      if (result === "provider-error") throw Error("provider failed");
      return result === "reject" ? '{"allowed":false}' : "invalid";
    });
    const backend = runtimeReviewer(runtime, "supervisor");
    const run = () => reviewTaskLifecycleProposal(payload, (prompt, signal) => backend.review(prompt, "fixture", "off", signal));
    if (expected === "reject") assert.equal(await run(), false);
    else await assert.rejects(run(), new RegExp(expected));
    assert.equal(runtime.opened.length, 1);
  }
});

test("validator supervisor retries an empty low-thinking response with thinking off", async () => {
  let calls = 0;
  const runtime = Object.assign(new FakeRuntime(() => ++calls === 1 ? "" : '{"allowed":true}'), {
    modelPreflight: async () => ({ available: true, thinkingSupported: true }),
  });
  const pair = await validatorRole(runtime, { defaults: { model: "fixture" } });
  assert.notEqual(typeof pair, "string");
  if (typeof pair === "string") throw new Error(pair);
  const backend = runtimeReviewer(runtime, "supervisor");
  const verdict = await reviewTaskLifecycleProposal('{"proposal":{"action":"propose-plan","plan":[]}}',
    (prompt, signal) => backend.review(prompt, pair.model, pair.thinking ?? "low", signal));
  assert.equal(verdict, true);
  assert.equal(runtime.opened.length, 1);
  const session = runtime.sessions.get(runtime.opened[0].key)!;
  assert.deepEqual(session.options.map(option => [option.model, option.thinking]), [["fixture", "low"], ["fixture", "off"]]);
});

test("empty provider response with thinking off is surfaced as invalid rather than rejection", async () => {
  let calls = 0;
  const runtime = new FakeRuntime(() => { calls++; return ""; });
  const backend = runtimeReviewer(runtime, "supervisor");
  await assert.rejects(
    reviewTaskLifecycleProposal('{"proposal":{"action":"propose-plan","plan":[]}}',
      (prompt, signal) => backend.review(prompt, "fixture", "off", signal)),
    /supervisor returned invalid JSON/,
  );
  assert.equal(calls, 1);
  assert.equal(runtime.opened.length, 1);
});

test("invalid supervisor output is not treated as an explicit rejection or approval", () => {
  for (const answer of ["", "yes", "{}", '{"allowed":"true"}', '{"allowed":true,"extra":1}', '[]', 'null']) {
    assert.throws(() => parseTaskLifecycleVerdict(answer), /supervisor returned (?:an )?invalid/);
  }
});
