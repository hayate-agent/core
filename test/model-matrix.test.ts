import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ModelMatrix, matrixOrigin, withMatrixOrigin } from "../src/model-matrix.js";
import { installCommands } from "../src/commands.js";
import { ExecutionStore } from "../src/execution.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";
import { PiRuntime, type PiSession } from "../src/runtime/pi.js";
test("main chats with a matrix keep the recovery hook boundary and never reroute a continuation", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "hayate-matrix-recovery-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(home, { force: true, recursive: true });
  });
  const seen: string[] = [];
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const models = await ModelRuntime.create({ refreshOnCreate: false });
  models.registerProvider("matrix-fixture", {
    api: "openai-completions",
    baseUrl: "https://offline.invalid/v1",
    apiKey: "offline",
    models: ["small", "big"].map((id) => ({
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
    model: "matrix-fixture/small",
    matrix: new ModelMatrix(home),
    tools: [],
    skillPaths: [],
    personaSections: async () => [],
    approvals: { mode: "off", tools: [] },
  });
  (runtime as any).modelRuntime = async () => models;
  const session = (await runtime.open("main")) as PiSession;
  try {
    // cli.ts always passes a matrix, even when none is configured.
    assert.equal(session.recoveryHookBoundaryProven(), true);
    writeFileSync(
      join(home, "model-matrix.json"),
      JSON.stringify({
        enabled: true,
        profile: "auto",
        models: ["small", "big"].map((id, i) => ({
          id,
          ref: "matrix-fixture/" + id,
          location: "cluster",
          modes: ["text"],
          ratings: { intelligence: i + 1 },
        })),
        profiles: [{ id: "auto", name: "Automatic", scope: "any", escalation: true, weights: {}, minimum: {} }],
      }),
    );
    assert.equal(await session.prompt("hello"), "done");
    assert.deepEqual(seen, ["big"]);
    assert.ok(await session.bindRecoveryTurn("turn-1", "main"));
    assert.equal(session.recoveryHookBoundaryProven(), true);
    assert.equal(await session.prompt("continue", { recoveryContinuation: { turnId: "turn-1" } }), "done");
    assert.deepEqual(seen, ["big", "small"]);
  } finally {
    await session.dispose();
  }
});
/** mem:room1 is confidential; p/cloud is an untrusted cloud model. */
function confidentialChat(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), "hayate-matrix-scope-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  writeFileSync(
    join(home, "model-matrix.json"),
    JSON.stringify({
      enabled: true,
      profile: "auto",
      models: [
        { id: "local", ref: "p/local", location: "cluster", trusted: true, modes: ["text"], ratings: {} },
        { id: "cloud", ref: "p/cloud", location: "cloud", trusted: false, modes: ["text"], ratings: {} },
      ],
      profiles: [{ id: "auto", name: "Automatic", scope: "any", escalation: true, weights: {}, minimum: {} }],
    }),
  );
  const policy = new ModelMatrix(home);
  policy.command("mem:room1", "mode", "confidential");
  const seen: Array<{ origin?: string; cloudBlocked: boolean }> = [];
  // Same check as a tool-free review session, whose own key has no chat.
  const probe = () => {
    let cloudBlocked = false;
    try {
      policy.check("review:1", "p/cloud");
    } catch {
      cloudBlocked = true;
    }
    seen.push({ origin: matrixOrigin(), cloudBlocked });
  };
  return { home, policy, seen, probe };
}
test("topic labelling of an ordinary message obeys the chat mode", async (t) => {
  const { seen, probe } = confidentialChat(t);
  const harness = new Harness({
    runtime: new FakeRuntime(),
    tickMs: 60000,
    busyMode: "queue",
    log: () => {},
    topicLabeler: async () => {
      probe();
      return ["subject"];
    },
  });
  harness.addChannel(new MemoryChannel());
  harness.onStateChange = async () => {};
  try {
    await harness.accept(msg("sensitive question"));
    await harness.drained();
    await harness.accept(msg("public question", "@owner:x", "mem:room2"));
    await harness.drained();
    assert.deepEqual(seen, [
      { origin: "mem:room1", cloudBlocked: true },
      { origin: "mem:room2", cloudBlocked: false },
    ]);
  } finally {
    await harness.stop(0);
  }
});
for (const blockedChild of [false, true])
  test(`startup recovery assessment obeys the chat mode (blocked child: ${blockedChild})`, async (t) => {
    const { home, seen, probe } = confidentialChat(t);
    const store = new ExecutionStore(join(home, "executions.json"));
    await store.load();
    if (blockedChild) {
      const child = await store.submit("mem:room1", "child", "Implement routing", "direct", 1, {
        taskId: "parent",
        depth: 0,
        original: "Fix routing",
      });
      const claimed = await store.claim(child.id);
      await store.intent(child.id, claimed.token!, "worktree-edit", "unsafe");
      await store.fail(child.id, claimed.token!, "worker-failed");
    }
    const harness = new Harness({
      runtime: new FakeRuntime(),
      executionStore: store,
      tickMs: 60000,
      busyMode: "queue",
      now: () => 1000,
      log: () => {},
      completionCheck: async () => {
        probe();
        return undefined;
      },
    });
    harness.onStateChange = async () => {};
    harness.restoreSessions([{ key: "mem:room1", task: { id: "parent", original: "Fix routing", state: "active", depth: 0 } }]);
    try {
      await harness.recoverTasks();
      assert.deepEqual(seen, [{ origin: "mem:room1", cloudBlocked: true }]);
    } finally {
      await harness.stop(0);
    }
  });
test("/btw and /bg inherit the mode of their chat", async (t) => {
  const { policy, seen, probe } = confidentialChat(t);
  const runtime = new FakeRuntime(() => {
    probe();
    return "done";
  });
  const harness = new Harness({ runtime, tickMs: 60000, busyMode: "queue", log: () => {} });
  harness.addChannel(new MemoryChannel());
  harness.onStateChange = async () => {};
  installCommands({
    harness,
    matrix: policy,
    approvals: { mode: "off", tools: [] },
    skills: () => [],
    reloadSkills: async () => {},
    personality: { available: async () => [], set: async () => {} },
    admins: [],
    agent: "agent",
    restart: async () => {},
  });
  try {
    for (const command of ["/btw sensitive question", "/bg sensitive work"]) {
      await harness.submit(msg(command));
      await harness.drained();
    }
    const keys = [...runtime.sessions.keys()];
    assert.equal(keys.length, 2);
    assert.equal(keys[0], "mem:room1:btw");
    assert.match(keys[1]!, /^mem:room1:bg:[0-9a-f]{6}$/);
    assert.deepEqual(
      seen,
      keys.map((origin) => ({ origin, cloudBlocked: true })),
    );
    for (const key of keys) {
      assert.equal(policy.selection(key).mode, "confidential");
      policy.check(key, "p/local");
      assert.throws(() => policy.check(key, "p/cloud"));
      assert.throws(() => policy.command(key, "mode", "auto"));
    }
    policy.check("mem:room2:btw", "p/cloud");
  } finally {
    await harness.stop(0);
  }
});
test('Auto reselects Main per task; local classification, context filtering and explicit modes remain independent', t => {
  const home = mkdtempSync(join(tmpdir(), 'auto-main-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const models = ['opus','astra','sonnet','flash','speed'].map((id,i) => ({
    id, ref:'p/'+id, location:i<3?'cloud':'cluster', trusted:i>=3, frontier:i<3, family:i===1?'gpt':'claude', modes:['text'],
    ratings:{intelligence:[5,5,4,3,2][i],reasoning:[5,5,4,3,2][i],planning:[5,5,4,3,2][i],speed:[3,4,4,2,3][i]},
  }));
  const profiles=['default','local','frontier'].map(id=>({id:'hayate-'+id,scope:'any',weights:{},minimum:{},roles:{speed:'speed'}}));
  writeFileSync(join(home,'model-matrix.json'),JSON.stringify({enabled:true,profile:'hayate-default',models,profiles}));
  const policy=new ModelMatrix(home), refs=new Set(models.map(m=>m.ref));
  assert.equal(policy.mainClassifier('chat',refs),'p/flash');
  for(const initial of ['p/opus','p/astra']){
    const light=policy.choose('chat',initial,refs,false,false,false,'simple');
    assert.equal(light,'p/speed');
    assert.equal(policy.choose('chat',light!,refs,false,false,false,'medium'),'p/sonnet');
    assert.equal(policy.choose('chat',light!,refs,false,false,false,'high'),'p/astra');
    assert.equal(policy.choose('chat',initial,refs,true,false,false,'simple'),'p/astra');
    assert.equal(policy.choose('chat',initial,refs,false,false),'p/sonnet');
    assert.equal(policy.choose('chat',initial,new Set(['p/opus','p/astra']),false,false,false,'simple'),'p/astra');
  }
  // A fast simple-only deployment can answer routine text, never an analysis or an unclassified turn.
  const spark={...models[4],id:'spark',ref:'p/spark',simpleOnly:true,ratings:{intelligence:2,reasoning:2,speed:5}};
  refs.add(spark.ref);
  writeFileSync(join(home,'model-matrix.json'),JSON.stringify({enabled:true,profile:'hayate-default',models:[...models,spark],
    profiles:profiles.map(p=>({...p,weights:{speed:2}}))}));
  assert.equal(policy.choose('chat','p/astra',refs,false,false,false,'simple'),'p/spark');
  assert.equal(policy.choose('chat','p/spark',refs,false,false),'p/sonnet');
  assert.equal(policy.choose('chat','p/spark',refs,false,false,false,'high'),'p/astra');
  assert.equal(policy.choose('chat','p/spark',refs,true,false,false,'simple'),'p/astra');
  assert.equal(policy.mainClassifier('chat',refs),'p/flash');
  // Frontier and Local narrow the working models, never the decision model.
  policy.command('chat','mode','frontier');
  assert.equal(policy.mainClassifier('chat',refs),'p/flash');
  assert.throws(()=>policy.check('chat','p/flash'),'it still does no work in frontier mode');
  assert.equal(policy.choose('chat','p/flash',refs,false,false,false,'simple'),'p/sonnet');
  assert.equal(policy.choose('chat','p/flash',refs,false,false,false,'high'),'p/astra');
  policy.command('chat','mode','confidential');
  assert.equal(policy.mainClassifier('chat',refs),'p/flash');
  assert.equal(policy.choose('chat','p/astra',refs,true,false,false,'high'),'p/flash');
});
test("routing policy survives restart per chat, failover respects scope, cooldown and ZDR", (t) => {
  const home = mkdtempSync(join(tmpdir(), "hayate-matrix-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  let now = 0;
  const policy = new ModelMatrix(home, () => now);
  const models = ["nano", "coding", "zdr", "external"].map((id, i) => ({
    id,
    ref: "p/" + id,
    location: i < 2 ? "cluster" : "cloud",
    trusted: i === 2,
    frontier: i >= 2,
    modes: ["text"],
    ratings: { intelligence: [4, 3, 4, 5][i] },
  }));
  const refs = new Set(models.map((m) => m.ref));
  writeFileSync(
    join(home, "model-matrix.json"),
    JSON.stringify({
      enabled: true,
      profile: "auto",
      models,
      profiles: [{ id: "auto", name: "Automatic", scope: "prefer-local", escalation: true, weights: {}, minimum: {} }],
    }),
  );
  const pick = (key = "one", analysis = false) => policy.choose(key, "p/nano", refs, analysis, false);
  assert.equal(pick(), "p/nano");
  assert.equal(pick("one", true), "p/external");
  assert.equal(policy.failed("p/nano", "400 invalid request"), false);
  assert.ok(policy.failed("p/nano", "503: unavailable"));
  assert.equal(pick(), "p/coding");
  now += 61000;
  assert.equal(pick(), "p/nano");
  policy.command("one", "mode", "confidential");
  assert.equal(new ModelMatrix(home).selection("one").mode, "confidential");
  assert.equal(pick("one", true), "p/zdr");
  assert.equal(pick("two"), "p/nano");
  assert.throws(() => policy.check("one", "p/external"));
  policy.check("one", "p/zdr");
  policy.command("one", "mode", "frontier");
  assert.equal(pick(), "p/external");
  assert.throws(() => policy.check("one", "p/nano"));
  policy.command("one", "mode", "auto");
  assert.equal(pick(), "p/nano");
});
test("parent placement follows concurrent workers, reviews and retries, without crossing chats", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "hayate-matrix-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const file = join(home, "model-matrix.json");
  const models = ["local", "main", "spare"].map((id, i) => ({
    id,
    ref: "p/" + id,
    location: i ? "cloud" : "cluster",
    trusted: !i,
    frontier: !!i,
    modes: ["text"],
    ratings: { intelligence: i + 2 },
  }));
  const matrix = {
    enabled: true,
    profile: "base",
    models,
    profiles: [
      { id: "base", name: "Base", scope: "any", weights: {}, minimum: {}, escalation: true },
      {
        id: "fixed",
        name: "Fixed",
        scope: "any",
        weights: {},
        minimum: {},
        escalation: true,
        main: "main",
        fallbacks: { main: "spare" },
      },
    ],
  };
  writeFileSync(file, JSON.stringify(matrix));
  const policy = new ModelMatrix(home, Date.now, (key) => (key === "worker" ? "private" : undefined));
  policy.command("private", "mode", "confidential");
  policy.command("other", "mode", "frontier");
  assert.throws(() => policy.check("worker", "p/main"));
  assert.throws(() => policy.command("worker", "mode", "auto"));
  await Promise.all(
    ["private", "other"].map((key) =>
      withMatrixOrigin(key, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        policy.check("review:1", key === "private" ? "p/local" : "p/main");
        assert.throws(() => policy.check("review:1", key === "private" ? "p/main" : "p/local"));
      }),
    ),
  );
  policy.command("other", "profile", "use Fixed");
  const refs = new Set(models.map((m) => m.ref));
  assert.equal(policy.choose("other", "p/local", refs, false, false), "p/main");
  assert.equal(policy.choose("other", "p/main", refs, false, false, true), "p/spare");
  policy.command("other", "profile", "reset");
  assert.equal(policy.selection("other").profile, undefined);
  rmSync(file);
  assert.throws(() => policy.check("worker", "p/main"));
});
