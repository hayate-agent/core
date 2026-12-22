import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  retainedCutoff,
  workerCheckpoint,
  holdCause,
  rolloutConflict,
} from "../src/worker-continuity.js";

test("retained silent hold yields one scoped status, never replays or leaks tool data", () => {
  const step = {
    task: "Nach dem Deployment durch Kitsoft prüfen",
    role: "simple",
  };
  const t: any = {
    strategy: "sequential",
    id: "id",
    plannedRoute: {},
    input: "Monitoring ausrollen",
    status: "paused",
    diagnosticCode: "assessment-blocked",
    assessmentHold: { step: 0, state: "blocked" },
    recoverySession: "s",
    settledEffect: { key: "step:id:0:simple", result: "" },
    checkpoint: JSON.stringify({
      plan: [step],
      outcomes: [],
      assessment: {
        index: 0,
        reply: "",
        receipt: { result: "blocked" },
        session: "s",
        tools: 20,
        evidence: [{ error: false, result: "secret" }],
        outputLimitWithoutText: true,
      },
    }),
  };
  const d = retainedCutoff(t);
  assert.equal(d?.cause, "ownership");
  assert.match(d!.text, /20 Werkzeugaufrufe/);
  assert.doesNotMatch(d!.text, /secret/);
  assert.equal(retainedCutoff({ ...t, intent: {} }), undefined);
  assert.equal(retainedCutoff({ ...t, status: "running" }), undefined);
  t.assessmentHold.cause = d?.cause;
  assert.equal(retainedCutoff(t), undefined);
});

test("failed summary: preserve native boundary, mandate, prior facts and evidence archive without reasoning", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "worker-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const event: any = {
    reason: "threshold",
    signal: new AbortController().signal,
    preparation: {
      firstKeptEntryId: "cut",
      tokensBefore: 41000,
      previousSummary: "verified previous result",
      messagesToSummarize: [{ role: "user", content: "Read only; no deploy." }],
      turnPrefixMessages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "PRIVATE" },
            { type: "toolCall", name: "read", id: "r" },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "r",
          toolName: "read",
          isError: false,
          content: [{ type: "text", text: "verified data".repeat(5000) }],
        },
      ],
    },
  };
  const result = await workerCheckpoint(event, dir);
  assert.equal(result?.compaction.firstKeptEntryId, "cut");
  const s = result!.compaction.summary;
  assert.match(s, /Read only; no deploy/);
  assert.match(s, /verified previous result/);
  assert.ok(s.length < 2000);
  assert.doesNotMatch(s, /PRIVATE/);
  const archive = await readFile(
    path.join(dir, (await readdir(dir)).find((f) => f.endsWith(".txt"))!),
    "utf8",
  );
  assert.doesNotMatch(archive, /PRIVATE/);
  assert.ok(archive.includes("verified data".repeat(5000)));
  assert.equal(
    await workerCheckpoint({ ...event, reason: "manual" }, dir),
    undefined,
  );
  assert.equal(
    await workerCheckpoint({ ...event, signal: AbortSignal.abort() }, dir),
    undefined,
  );
});
test("host identifies conflicting rollout responsibility even with no classifier rationale; unknown strings are never published", () => {
  assert.equal(
    rolloutConflict(
      "Stack über GitOps ausrollen",
      "Nach dem Deployment durch Kitsoft prüfen",
      [],
    ),
    true,
  );
  assert.equal(
    rolloutConflict("Deploy the service", "Check status", ["No rollout"]),
    true,
  );
  assert.equal(
    rolloutConflict("Check service only", "After deployment by partner", []),
    false,
  );
  assert.equal(holdCause("secret: value"), undefined);
  assert.equal(holdCause("__proto__"), undefined);
  assert.equal(holdCause("ownership"), "ownership");
});
test("real SDK reduces 4096 and 16384 to one at Samuel pressure; recovered context leaves the configured output available", async () => {
  const { clampMaxTokensToContext } = await import(
    new URL(
      "api/simple-options.js",
      import.meta.resolve("@earendil-works/pi-ai"),
    ).href
  );
  const model = { contextWindow: 65536 };
  const context = (n: number) => ({
    messages: [
      {
        role: "assistant",
        timestamp: 1,
        stopReason: "toolUse",
        content: [],
        usage: { totalTokens: n },
      },
    ],
  });
  for (const budget of [4096, 16384])
    assert.equal(clampMaxTokensToContext(model, context(61740), budget), 1);
  assert.equal(clampMaxTokensToContext(model, context(32768), 16384), 16384);
});
