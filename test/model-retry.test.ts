import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "../src/config.js";
import { DEFAULT_MODEL_RETRY, modelRetryDelayMs, modelRetryOverride, modelRetryPolicy } from "../src/model-retry.js";
import { PiRuntime } from "../src/runtime/pi.js";

test("default policy backs off progressively: 3s, 6s, 12s, 24s, 48s, then the 60s cap", () => {
  const policy = modelRetryPolicy(undefined);
  assert.deepEqual(policy, DEFAULT_MODEL_RETRY);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 30].map(attempt => modelRetryDelayMs(policy, attempt)), [3000, 6000, 12000, 24000, 48000, 60000, 60000, 60000]);
  assert.deepEqual(modelRetryOverride(modelRetryPolicy({ maxRetries: 0 })).retry.enabled, false);
});

test("modelRetry configuration is validated and optional", () => {
  assert.equal(defaultConfig().modelRetry, undefined);
  assert.deepEqual(defaultConfig({ modelRetry: { baseDelayMs: 5000 } }).modelRetry, { baseDelayMs: 5000 });
  for (const bad of [null, [], { unknown: 1 }, { maxRetries: -1 }, { maxRetries: 21 }, { maxRetries: 1.5 }, { baseDelayMs: 0 },
    { baseDelayMs: 5000, maxDelayMs: 1000 }, { maxDelayMs: 3_600_001 }, { baseDelayMs: "3000" }]) {
    assert.throws(() => defaultConfig({ modelRetry: bad } as never), /modelRetry/, JSON.stringify(bad));
  }
});

/** Real SDK, real HTTP: transient 503s are retried with growing gaps; permanent errors are not. */
async function fixture(t: import("node:test").TestContext, statuses: number[], retry: Parameters<typeof modelRetryPolicy>[0]) {
  const arrivals: number[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const status = statuses[arrivals.length] ?? 200;
      arrivals.push(Date.now());
      if (status !== 200) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: status === 503 ? "503 Service Unavailable: upstream connect error" : "invalid api key", type: "x" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const choice of [{ index: 0, delta: { role: "assistant", content: "recovered" }, finish_reason: null }, { index: 0, delta: {}, finish_reason: "stop" }])
        res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [choice] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const home = await mkdtemp(path.join(os.tmpdir(), "model-retry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const models = await ModelRuntime.create();
  models.registerProvider("retry-http", { api: "openai-completions", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, apiKey: "k",
    models: [{ id: "m", name: "m", api: "openai-completions", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
  const runtime = new PiRuntime({ cwd: home, sessionsDir: path.join(home, "sessions"), model: "retry-http/m", skillPaths: [], personaSections: async () => [],
    approvals: { mode: "off", tools: [] }, modelRetry: () => retry });
  (runtime as unknown as { modelRuntime: () => Promise<unknown> }).modelRuntime = async () => models;
  const session = await runtime.open("api:retry") as unknown as { prompt(text: string): Promise<string>; dispose(): Promise<void>; session: { settingsManager: { getRetrySettings(): unknown }; subscribe(listener: (event: { type: string; delayMs?: number; attempt?: number }) => void): () => void } };
  t.after(() => session.dispose());
  return { arrivals, session };
}

test("PI session uses the host policy, not PI's shorter 2s/3-try default", async t => {
  const { session } = await fixture(t, [], undefined);
  assert.deepEqual(session.session.settingsManager.getRetrySettings(), { enabled: true, maxRetries: 6, baseDelayMs: 3000, maxAgentDelayMs: 60000 });
});

test("503 from the provider is retried with exponentially growing intervals until it recovers", async t => {
  const { arrivals, session } = await fixture(t, [503, 503, 503], { baseDelayMs: 120, maxDelayMs: 5000, maxRetries: 4 });
  const scheduled: number[] = [];
  session.session.subscribe(event => { if (event.type === "auto_retry_start") scheduled.push(event.delayMs!); });
  assert.equal(await session.prompt("hello"), "recovered");
  assert.equal(arrivals.length, 4, "three failures, then one success");
  // Deterministic: the SDK's announced waits double per attempt.
  assert.deepEqual(scheduled, [120, 240, 480]);
  // Observed gaps include load-dependent request time, so only the lower bound is exact:
  // the next request never arrives earlier than the announced wait.
  const gaps = arrivals.slice(1).map((at, index) => at - arrivals[index]!);
  assert.ok(gaps[0]! >= 115 && gaps[1]! >= 235 && gaps[2]! >= 475, `gaps ${gaps}`);
});

test("retries are bounded: persistent 503 surfaces the error after maxRetries", async t => {
  const { arrivals, session } = await fixture(t, [503, 503, 503, 503, 503, 503], { baseDelayMs: 20, maxDelayMs: 100, maxRetries: 2 });
  await assert.rejects(session.prompt("hello"), /503|unavailable|upstream/i);
  assert.equal(arrivals.length, 3, "initial request plus exactly two retries");
});

test("a permanent provider error (invalid credentials) is not retried", async t => {
  const { arrivals, session } = await fixture(t, [401, 401], { baseDelayMs: 20, maxDelayMs: 100, maxRetries: 5 });
  await assert.rejects(session.prompt("hello"), /invalid api key|401/i);
  assert.equal(arrivals.length, 1);
});
