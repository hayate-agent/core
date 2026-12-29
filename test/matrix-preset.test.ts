import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessmentPolicyStamp } from "../src/completion-check.js";
import { Harness } from "../src/harness.js";
import { ModelMatrix, matrixOrigin, withMatrixOrigin } from "../src/model-matrix.js";
import { ValidatorRegistry } from "../src/validator.js";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PiRuntime } from "../src/runtime/pi.js";
import { FakeRuntime } from "./fakes.js";
import { allowsPlan, plannedRoute, type PlannedRoute } from "../src/work-routing.js";

test("Samuel: coupled presets constrain all roles, survive restart and never alter another chat", (t) => {
  const home = mkdtempSync(join(tmpdir(), "samuel-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const models = ["qwen", "muse", "gpt", "claude", "other"].map((family, i) => ({
    family,
    id: family,
    ref: "p/" + family,
    location: i < 2 ? "cluster" : "cloud",
    trusted: i < 2 || i === 4,
    frontier: i >= 2,
    modes: ["text"],
    ratings: { intelligence: 4 },
  }));
  const profiles = ["local", "default", "frontier"].map((id, i) => {
    const a = i === 0 ? "qwen" : "gpt",
      w = i === 2 ? "claude" : "muse";
    return {
      id: "hayate-" + id,
      name: ["Local", "Default", "Frontier"][i],
      scope: i === 0 ? "local" : "any",
      escalation: i !== 0,
      minimum: {},
      weights: {},
      roles: { planning: a, dispatcher: a, validator: a, speed: w, coding: w, reasoning: a, review: w },
    };
  });
  writeFileSync(join(home, "model-matrix.json"), JSON.stringify({ models, profiles, profile: "hayate-default", enabled: true }));
  const policy = new ModelMatrix(home),
    roles = { enabled: true, roles: {} };
  for (const [name, mode, expected] of [
    ["Local", "confidential", ["p/qwen", "p/muse"]],
    ["Frontier", "frontier", ["p/gpt", "p/claude"]],
    ["Default", "auto", ["p/gpt", "p/muse"]],
  ] as const) {
    policy.command("chat", "profile", "use " + name);
    assert.equal(new ModelMatrix(home).selection("chat").mode, mode);
    const pairs = policy.roleConfig("chat", roles)!.roles!;
    assert.equal(pairs.dispatcher?.model, expected[0]);
    assert.equal(pairs.validator?.model, expected[0]);
    assert.equal(pairs.medium?.model, expected[1]);
    for (const pair of Object.values(pairs)) policy.check("chat", pair.model!);
    if (mode !== "auto") withMatrixOrigin("chat", () => assert.throws(() => policy.check("review:child", "p/other")));
    assert.equal(policy.selection("other").mode, "auto");
  }
  policy.command("chat", "mode", "confidential");
  assert.equal(policy.selection("chat").profile, "hayate-local");
  policy.command("chat", "mode", "frontier");
  assert.equal(policy.selection("chat").profile, "hayate-frontier");
  policy.command("chat", "mode", "auto");
  assert.equal(policy.selection("chat").profile, "hayate-default");
  assert.deepEqual(roles.roles, {});
});

function boundMatrix(t: { after(fn: () => void): void }, fallback: boolean) {
  const home = mkdtempSync(join(tmpdir(), "matrix-bound-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const models = ["muse", "gpt", "claude"].map((family) => ({
    family,
    id: family,
    ref: "p/" + family,
    location: family === "muse" ? "cluster" : "cloud",
    trusted: family === "muse",
    frontier: family !== "muse",
    modes: ["text"],
    ratings: {},
  }));
  const profile = (id: string, main: string) => ({
    id,
    name: id,
    scope: "any",
    escalation: true,
    minimum: {},
    weights: {},
    roles: { planning: main, validator: main, reasoning: main, speed: "muse", coding: "muse", review: "muse" },
    ...(fallback && main === "gpt" ? { fallbacks: { planning: "claude", validator: "claude", reasoning: "claude" } } : {}),
  });
  const profiles = [profile("hayate-default", "gpt"), profile("hayate-local", "muse")];
  writeFileSync(join(home, "model-matrix.json"), JSON.stringify({ models, profiles, profile: "hayate-default", enabled: true }));
  const clock = { now: 1_000_000 };
  const matrix = new ModelMatrix(home, () => clock.now);
  const base = { enabled: true, roles: { dispatcher: { model: "p/base" }, validator: { model: "p/base-judge" } } };
  const plan = (stored?: PlannedRoute): PlannedRoute => {
    const roles = stored ? matrix.executionRoles("chat", base, stored)! : matrix.roleConfig("chat", base)!;
    const pairs = roles.roles!;
    const workers = [...new Set([pairs.dispatcher, pairs.simple, pairs.medium, pairs.high].map((pair) => pair!.model!))];
    const validators = [...new Set([pairs.validator, pairs.reviewer].map((pair) => pair!.model!))];
    const route = plannedRoute(
      { mode: "active", profiles: [{ main: "p/main", routine: "medium", analysis: "high", workers, validators }] },
      roles,
      "p/main",
    )!;
    return { ...route, matrixProfile: matrix.preset("chat")?.id };
  };
  return { home, matrix, base, clock, plan };
}

test("reassigning a profile role never stops work that already runs (regression: Samuel lost a repair step)", (t) => {
  const { home, matrix, plan } = boundMatrix(t, false);
  const stored = plan();
  assert.equal(stored.roleModels?.high, "p/gpt");
  const file = join(home, "model-matrix.json"), data = JSON.parse(readFileSync(file, "utf8"));
  const active = data.profiles.find((p: { id: string }) => p.id === "hayate-default");
  Object.assign(active.roles, { speed: "claude", reasoning: "claude", planning: "claude", validator: "claude" });
  writeFileSync(file, JSON.stringify(data));
  for (const model of [undefined, "p/muse", "p/gpt"]) assert.equal(allowsPlan(stored, plan(stored), model), true);
  assert.equal(plan().roleModels?.simple, "p/claude"); // new work follows the new assignment
  // The chat's own restriction still applies: confidential never keeps a cloud model.
  matrix.command("chat", "mode", "confidential");
  assert.equal(allowsPlan(stored, plan(stored), "p/gpt"), false);
});

test("a cooldown during a running plan never revokes its stored roles", (t) => {
  for (const fallback of [true, false]) {
    const { matrix, plan } = boundMatrix(t, fallback);
    const stored = plan();
    assert.equal(stored.validator, "p/gpt");
    assert.equal(matrix.failed("p/gpt", "HTTP 429"), true);
    assert.equal(allowsPlan(stored, plan(stored), "p/muse"), true);
    assert.equal(allowsPlan(stored, plan(stored), "p/gpt"), true);
    // New plans still avoid the failing model.
    if (fallback) assert.equal(plan().validator, "p/claude");
    else assert.throws(() => plan(), /No eligible model/);
  }
});

test("a plan admitted on a fallback keeps it after the cooldown ends", (t) => {
  const { matrix, clock, plan } = boundMatrix(t, true);
  matrix.failed("p/gpt", "HTTP 503");
  const stored = plan();
  assert.equal(stored.planner, "p/claude");
  clock.now += 3_600_000;
  assert.equal(plan().planner, "p/gpt");
  assert.equal(allowsPlan(stored, plan(stored), "p/claude"), true);
});

test("a mode change still revokes stored roles that are no longer eligible", (t) => {
  const { matrix, plan } = boundMatrix(t, true);
  const stored = plan();
  matrix.command("chat", "mode", "confidential");
  assert.equal(allowsPlan(stored, plan(stored)), false);
});

/** Writes a selection as the old /mode command did: a mode without a profile. */
function saveModeOnly(home: string, key: string, mode: string) {
  mkdirSync(join(home, "matrix-chats"), { recursive: true });
  writeFileSync(join(home, "matrix-chats", createHash("sha256").update(key).digest("hex") + ".json"), JSON.stringify({ mode }));
}

test("a saved mode without a profile is paired with its preset", (t) => {
  const { home, matrix, base } = boundMatrix(t, false);
  saveModeOnly(home, "chat", "confidential");
  assert.deepEqual(matrix.selection("chat"), { mode: "confidential", profile: "hayate-local" });
  assert.equal(matrix.roleConfig("chat", base)?.roles?.validator?.model, "p/muse");
  assert.throws(() => matrix.check("chat", "p/gpt"));
});

/** All three presets, with a selectable matrix-wide default. */
function defaultMatrix(t: { after(fn: () => void): void }, profile: string) {
  const home = mkdtempSync(join(tmpdir(), "matrix-default-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const models = ["muse", "gpt"].map((family) => ({
    family,
    id: family,
    ref: "fixture/" + family,
    location: family === "muse" ? "cluster" : "cloud",
    trusted: family === "muse",
    frontier: family !== "muse",
    modes: ["text"],
    ratings: {},
  }));
  const profiles = [
    ["hayate-local", "muse"],
    ["hayate-default", "gpt"],
    ["hayate-frontier", "gpt"],
  ].map(([id, main]) => ({
    id,
    name: id,
    scope: "any",
    escalation: true,
    minimum: {},
    weights: {},
    roles: { planning: main, validator: main, reasoning: main, speed: main, coding: main, review: main },
  }));
  writeFileSync(join(home, "model-matrix.json"), JSON.stringify({ models, profiles, profile, enabled: true }));
  return { home, matrix: new ModelMatrix(home) };
}

for (const [profile, mode, allowed, denied] of [
  ["hayate-local", "confidential", "fixture/muse", "fixture/gpt"],
  ["hayate-frontier", "frontier", "fixture/gpt", "fixture/muse"],
] as const)
  test(`${profile} as matrix default works for chats without a saved selection`, (t) => {
    const { home, matrix } = defaultMatrix(t, profile);
    const verify = () => {
      assert.deepEqual(matrix.selection("new"), { mode, profile });
      assert.equal(matrix.preset("new")?.id, profile);
      assert.equal(matrix.roleConfig("new", { enabled: true, roles: {} })?.roles?.validator?.model, allowed);
      matrix.check("new", allowed);
      assert.throws(() => matrix.check("new", denied), /not eligible/);
      withMatrixOrigin("new", () => {
        matrix.check("plan:helper", allowed);
        assert.throws(() => matrix.check("plan:helper", denied), /not eligible/);
      });
    };
    verify();
    matrix.command("new", "profile", "reset");
    verify();
    // An explicitly saved auto stays auto, also after a reset.
    saveModeOnly(home, "explicit", "auto");
    for (const reset of [false, true]) {
      if (reset) matrix.command("explicit", "profile", "reset");
      assert.deepEqual(matrix.selection("explicit"), { mode: "auto", profile: "hayate-default" });
      matrix.check("explicit", allowed);
      matrix.check("explicit", denied);
    }
  });

test("an ephemeral helper session follows its originating chat, not the matrix default", async (t) => {
  const { home, matrix } = defaultMatrix(t, "hayate-local");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const seen: string[] = [];
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const models = await ModelRuntime.create({ refreshOnCreate: false });
  models.registerProvider("fixture", {
    api: "openai-completions",
    baseUrl: "https://offline.invalid/v1",
    apiKey: "offline",
    models: ["muse", "gpt"].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      contextWindow: 131072,
      maxTokens: 4096,
      cost,
    })),
    streamSimple: (model: any) => {
      seen.push(model.id);
      const message = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        content: [{ type: "text", text: "done" }],
        stopReason: "stop",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...cost, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message } as never);
        stream.end();
      });
      return stream;
    },
  } as never);
  await models.getAvailable();
  const runtime = new PiRuntime({
    cwd: home,
    sessionsDir: join(home, "sessions"),
    model: "fixture/muse",
    matrix,
    tools: [],
    skillPaths: [],
    personaSections: async () => [],
    approvals: { mode: "off", tools: [] },
  });
  (runtime as any).modelRuntime = async () => models;
  const ask = (chat: string) =>
    withMatrixOrigin(chat, async () => {
      const session = await runtime.open("plan:helper", { ephemeral: true, assessmentPurpose: "dispatch-plan" });
      try {
        return await session.prompt("plan", { model: "fixture/gpt" });
      } finally {
        await session.dispose();
      }
    });
  matrix.command("frontier-chat", "profile", "use hayate-frontier");
  assert.equal(await ask("frontier-chat"), "done");
  assert.deepEqual(seen, ["gpt"]);
  // A chat on the Local default must never reach the cloud model.
  await ask("new").catch(() => undefined);
  assert.deepEqual(seen, ["gpt"]);
});

test("the assessment policy identity ignores cooldowns", (t) => {
  const { matrix, base } = boundMatrix(t, true);
  const before = matrix.policyRoles("chat", base);
  matrix.failed("p/gpt", "HTTP 429");
  assert.equal(matrix.roleConfig("chat", base)?.roles?.validator?.model, "p/claude");
  assert.deepEqual(matrix.policyRoles("chat", base), before);
  assert.equal(matrix.policyRoles(undefined, base), base);
});

for (const path of ["recoverTasks", "tick"] as const)
  for (const trigger of ["unpaired saved mode", "provider outage"] as const)
    test(`${path}: ${trigger} in one chat neither rejects nor skips the next chat`, async (t) => {
      const { home, matrix, base } = boundMatrix(t, false);
      // This matrix has no frontier preset, so that saved mode cannot be paired.
      if (trigger === "unpaired saved mode") saveModeOnly(home, "mem:broken", "frontier");
      else matrix.failed("p/gpt", "HTTP 503");
      matrix.command("mem:healthy", "mode", "confidential");
      assert.throws(() => matrix.roleConfig("mem:broken", base));
      const registry = new ValidatorRegistry();
      registry.register({ apiVersion: 1, name: "fixture", version: 1, assess: async () => undefined });
      registry.select("fixture");
      let turns = 0;
      const harness = new Harness({
        runtime: new FakeRuntime(() => {
          turns++;
          return "must not run";
        }),
        tickMs: 60000,
        busyMode: "queue",
        log: () => {},
        assessmentPolicy: () => assessmentPolicyStamp(registry, { config: matrix.policyRoles(matrixOrigin(), base) }),
        completionCheck: async () => {
          matrix.roleConfig(matrixOrigin()!, base); // real selection still fails closed
          return { state: "blocked" };
        },
      });
      harness.onStateChange = async () => {};
      harness.restoreSessions(
        ["mem:broken", "mem:healthy"].map((key) => ({
          key,
          task: { id: key, original: "Retained task", state: "active", depth: 0, recoveryEnrollment: "current" },
        })) as never,
      );
      try {
        await harness[path]();
        const broken = harness.state("mem:broken").task!;
        assert.equal(broken.recoveryRetry?.diagnostic, "technical");
        assert.equal(broken.recoveryAdmission, undefined);
        assert.equal(harness.state("mem:healthy").task!.supervisorDecision?.verdict, "blocked");
        assert.equal(turns, 0);
      } finally {
        await harness.stop(0);
      }
    });

test("a plan without matrixProfile keeps base roles under an active preset", (t) => {
  const { matrix, base } = boundMatrix(t, true);
  const legacy = { planner: "p/base", validator: "p/base-judge" };
  assert.equal(matrix.roleConfig("chat", base)?.roles?.validator?.model, "p/gpt");
  assert.equal(matrix.executionRoles("chat", base, legacy), base);
  withMatrixOrigin("chat", () => assert.equal(matrix.executionRoles("chat", base, legacy)?.roles?.validator?.model, "p/base-judge"));
});
