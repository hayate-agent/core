import { PermanentDeliveryError } from "../src/types.js";
import { PreDeliveryError } from "../src/runtime/pre-delivery-error.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalPreview, Harness, NO_REPLY } from "../src/harness.js";
import { FakeRuntime, MemoryChannel, msg, ROOM } from "./fakes.js";

function setup(answer?: (t: string, k: string) => string) {
  const runtime = new FakeRuntime(answer);
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", log: () => {} });
  const ch = new MemoryChannel();
  harness.addChannel(ch);
  return { runtime, harness, ch };
}

test("steering sent during graceful drain is explicitly rejected before delivery", async () => {
  const { harness, runtime } = setup();
  const session = await harness.sessionFor("mem:room1");
  const active = runtime.sessions.get("mem:room1")!;
  active.hold();
  await harness.submit(msg("active turn"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(active.prompts, ["active turn"]);
  const stopped = harness.stop(1000);
  try {
    await assert.rejects(harness.accept({ ...msg("late steering"), id: "late-steering", deliveryMode: "steer" }),
      (err: unknown) => err instanceof PreDeliveryError && err.code === "PRE_DELIVERY_REJECTED");
    assert.deepEqual(active.prompts, ["active turn"]);
    assert.ok(!harness.pendingInputs().some(input => input.id === "late-steering"));
  } finally {
    await stopped;
  }
  assert.equal(session, active);
});

test("generated work in a human conversation cannot inherit an interactive model lane", async () => {
  const { harness, runtime } = setup(() => "offline fixture");
  let backgroundTurns = 0;
  try {
    for (const source of ["channel", "api", "host", "cron", "loop", "heartbeat", "goal"] as const) {
      const count = runtime.sessions.get("mem:room1")?.options.length ?? 0;
      await harness.submit({ ...msg(`offline ${source}`), source, turn: { modelWork: "interactive" } });
      await harness.drained();
      const options = runtime.sessions.get("mem:room1")?.options ?? [];
      // A scheduling hint must not make an otherwise unauthorized host/timer
      // event runnable. Inspect only turns admitted by the existing gates.
      if (options.length === count) continue;
      assert.equal(options.at(-1)?.modelWork,
        source === "channel" || source === "api" ? "interactive" : "background", source);
      if (source !== "channel" && source !== "api") backgroundTurns++;
    }
    assert.ok(backgroundTurns > 0, "exercise actual generated turns, not just rejected host events");
  } finally { await harness.stop(1000); }
});

for (const source of ["channel", "api"] as const) {
  test(`stop suppresses runtime prose for ${source}, clears queue and permits a fresh turn`, async () => {
    const { harness, runtime, ch } = setup(() => "old handover");
    harness.onStateChange = async () => {};
    try {
      const session = await harness.sessionFor("mem:room1");
      runtime.sessions.get("mem:room1")!.hold();
      await harness.submit({ ...msg("work"), id: "stopped", source, progressId: source === "channel" ? "progress" : undefined });
      await new Promise<void>(r => setImmediate(r));
      await harness.submit({ ...msg("queued"), source });
      assert.equal(await harness.stopConversation("mem:room1"), 1);
      await harness.drained();
      assert.ok(ch.sent.every(entry => !entry.text.includes("old handover")));
      assert.equal(ch.sent[0]?.meta?.outcome, "cancelled");
      assert.deepEqual(harness.pendingInputs(), []);
      assert.equal(harness.state("mem:room1").cancelling, undefined);
      runtime.answer = () => "fresh answer";
      await harness.submit({ ...msg("new work"), source });
      await harness.drained();
      assert.equal(ch.texts().at(-1), "fresh answer");
      assert.deepEqual((session as import("./fakes.js").FakeSession).prompts, ["work", "new work"]);
    } finally { await harness.stop(1000); }
  });
}

test("editable gateway final references survive durable outbox restore and follow finished telemetry", async () => {
  const runtime = new FakeRuntime(() => "done");
  const harness = new Harness({ runtime, tickMs: 60000, gateways: { progress: "reduced" } });
  const order: string[] = [];
  let finished = false;
  let fail = true;
  harness.addChannel({ name: "mem", editableProgress: true, async start() {}, async stop() {},
    async turnStatus(_to, input, status) {
      assert.ok(input.progressId);
      if (status === "completed") { await new Promise((r) => setTimeout(r, 5)); finished = true; order.push("finished"); }
    },
    async send(_to, _text, meta) { assert.ok(finished); assert.ok(meta?.progressId); order.push("send"); if (fail) throw Error("network"); },
  });
  harness.onStateChange = async () => {};
  await harness.accept({ ...msg("work"), id: "editable-input" });
  for (let i = 0; i < 100 && !order.includes("send"); i++) await new Promise((r) => setTimeout(r, 5));
  const entries = harness.outboxEntries();
  assert.equal(entries.length, 1);
  assert.ok(entries[0].progressId);
  assert.deepEqual(order.slice(0, 2), ["finished", "send"]);
  fail = false;
  const restored = new Harness({ runtime: new FakeRuntime(), tickMs: 60000 });
  let metaSeen: any;
  restored.addChannel({ name: "mem", async start() {}, async stop() {}, async send(_to, _text, meta) { metaSeen = meta; } });
  restored.restoreOutbox(JSON.parse(JSON.stringify(entries))); restored.releaseRestored();
  await restored.drained();
  assert.equal(metaSeen.progressId, entries[0].progressId);
});

test("pre-turn rotation seeds the replacement before delivering the original prompt exactly once", async () => {
  const runtime = new FakeRuntime();
  const order: string[] = [];
  const opened: import("../src/types.js").RuntimeSession[] = [];
  const open = runtime.open.bind(runtime);
  runtime.open = async (key, options) => {
    const session = await open(key, options);
    session.seedHandover = async (text) => { assert.equal(text, "checkpoint"); order.push("seed"); };
    const prompt = session.prompt.bind(session);
    session.prompt = async (text, opts) => { order.push("prompt"); return prompt(text, opts); };
    opened.push(session);
    return session;
  };
  const harness = new Harness({ runtime, tickMs: 60000, contextMaintenance: {
    beforeTurn: async (_key, _session, rotate, _to, text) => {
      assert.equal(text, "original operator input");
      await rotate({ phase: "prepared", from: "old", text: "checkpoint" });
      return "handover notice";
    },
    guidance: async () => { order.push("guidance"); return ""; },
    boundary: async () => { order.push("after"); return undefined; },
  } });
  const ch = new MemoryChannel(); harness.addChannel(ch);
  await harness.submit(msg("original operator input")); await harness.drained();
  assert.deepEqual(order, ["seed", "guidance", "prompt", "after"]);
  assert.equal((opened[0] as any).prompts.length, 0);
  assert.deepEqual((opened[1] as any).prompts, ["original operator input"]);
  assert.deepEqual(ch.texts(), ["echo: original operator input\n\nhandover notice"]);
  await harness.stop(1000);
});

test("turn-end continuation checkpoints one bounded follow-up and does not install a polling heartbeat", async () => {
  let harness!: Harness;
  let calls = 0;
  const runtime = new FakeRuntime(() => {
    calls++;
    harness.planContinuation("mem:room1", { state: "continue", next: "authorized next step" });
    return "checkpoint";
  });
  harness = new Harness({ runtime, tickMs: 60000, completionCheck: async () => ({ state: "continue", next: "authorized next step", progress: { advanced: false } }) });
  harness.addChannel(new MemoryChannel());
  const snapshots: any[] = [];
  harness.onStateChange = async () => { snapshots.push(structuredClone(harness.pendingInputs())); };
  await harness.submit(msg("authorized task")); await harness.drained();
  assert.equal(calls, 20, "20 attempts without fresh host evidence, including the initial turn");
  assert.ok(snapshots.some((s) => s.some((i: any) => i.continuationDepth === 1 && !i.started)));
  await harness.tick(); await harness.drained();
  assert.equal(harness.state("mem:room1").heartbeat, undefined);
  assert.equal(calls, 20);
  await harness.stop(1000);
});

test("replayed turn does not inherit an interrupted execution's continuation plan", async () => {
  const { harness, runtime } = setup(() => "finished");
  harness.restorePending([{ ...msg("resume"), id: "interrupted", started: true, continuation: { state: "continue", next: "obsolete step" } }]);
  harness.releaseRestored(); await harness.drained();
  assert.equal(runtime.sessions.get("mem:room1")?.prompts.length, 1);
  await harness.stop(1000);
});

test("startup adopts a pending maintenance notice durably with its stable delivery ID", async () => {
  let acknowledged = false;
  let saves = 0;
  const notice = { id: "maintenance-stable-id", sessionKey: "mem:room1", to: ROOM, text: "♻️ Kontext kompaktiert." };
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, log: () => {}, contextMaintenance: {
    guidance: async () => "", boundary: async () => undefined,
    flushNotices: async (deliver) => {
      if (acknowledged) return;
      await deliver(notice);
      assert.ok(saves > 0);
      acknowledged = true;
    },
  } });
  harness.onStateChange = async () => { saves++; };
  // Crash after outbox save but before notice acknowledgement: entry already restored.
  harness.restoreOutbox([notice]);
  const ch = new MemoryChannel(); harness.addChannel(ch);
  await harness.start();
  assert.equal(harness.outboxEntries().length, 1);
  assert.equal(harness.outboxEntries()[0].id, notice.id);
  assert.equal(acknowledged, true);
  harness.releaseRestored();
  await harness.drained();
  assert.deepEqual(ch.texts(), [notice.text]);
  await harness.stop(1000);
});

test("maintenance notices follow the working reply, including silent turns and failures", async () => {
  for (const answer of ["work done", NO_REPLY]) {
    for (const fails of [false, true]) {
      const runtime = new FakeRuntime(() => answer);
      const harness = new Harness({ runtime, tickMs: 60_000, log: () => {}, contextMaintenance: {
        guidance: async () => "",
        boundary: async () => { if (fails) throw Error("private detail"); return "♻️ Kontext kompaktiert."; },
      } });
      const ch = new MemoryChannel(); harness.addChannel(ch);
      await harness.submit(msg("do work"));
      await harness.drained();
      if (answer === NO_REPLY) assert.deepEqual(ch.texts(), []);
      else {
        assert.equal(ch.texts().length, 1);
        const text = ch.texts()[0];
        assert.ok(text.startsWith("work done"));
        assert.match(text, fails ? /kein bestätigter Abschluss/ : /Kontext kompaktiert/);
        assert.doesNotMatch(text, /NO_REPLY|private detail/);
      }
      await harness.stop(1000);
    }
  }
});

test("resume reserves session opening against concurrent resumes and inbound turns", async () => {
  const { harness, runtime, ch } = setup();
  const original = runtime.open.bind(runtime);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  runtime.open = async (key, options) => { await gate; return original(key, options); };
  const switching = harness.resumeSession("mem:room1", "chosen");
  await assert.rejects(harness.resumeSession("mem:room1", "another"), /active or queued/);
  const input = harness.submit(msg("during resume"));
  release();
  await switching;
  await input;
  await harness.drained();
  assert.deepEqual(ch.texts(), ["echo: during resume"]);
  await harness.stop(1000);
});

test("hung channels share a single bounded shutdown deadline", async () => {
  const {harness,ch} = setup();
  await harness.submit(msg("hello"));
  await harness.drained();
  ch.stop = async () => new Promise<void>(() => {});
  harness.addChannel({name:"hung-second",async start(){},async send(){},async stop(){await new Promise<void>(()=>{});}});
  const started = Date.now();
  await Promise.race([harness.stop(30),new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error("shutdown exceeded limit")),500);timer.unref();})]);
  assert.ok(Date.now()-started<500);
});

test("stuck asynchronous session cleanup cannot block channel shutdown", async () => {
  const { harness, ch } = setup();
  await harness.submit(msg("hello"));
  await harness.drained();
  const state = [...harness.sessions.values()][0];
  state.session!.dispose = () => new Promise<void>(() => {});
  let stopped = false;
  ch.stop = async () => { stopped = true; };
  const deadline = new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(Error("shutdown hung")), 1000); timer.unref(); });
  await Promise.race([harness.stop(20), deadline]);
  assert.equal(stopped, true);
});

test("async gateway initialization orders telemetry without blocking durable replies", async () => {
  const {harness,ch,runtime} = setup();
  const open = runtime.open.bind(runtime);
  runtime.open = async (key,options) => {
    const session = await open(key,options);
    const prompt = session.prompt.bind(session);
    session.prompt = async (text, opts) => {
      for (let i=0;i<60;i++) opts?.onEvent?.({type:"text",delta:"x"});
      opts?.onEvent?.({type:"tool",phase:"start",name:"bash"});
      opts?.onEvent?.({type:"tool",phase:"end",name:"bash"});
      opts?.onEvent?.({type:"usage",input:1,output:1,cacheRead:0,cacheWrite:0,costUsd:0});
      return prompt(text,opts);
    };
    return session;
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release=resolve;});
  const order: string[] = [];
  const channel = ch as import("../src/types.js").Channel;
  channel.turnStatus = async (_to,_input,status) => {
    if (status === "started") {await gate; order.push("started");}
    else order.push(status);
  };
  channel.turnEvent = (_to,event) => {order.push(event.type);};
  await harness.submit(msg("hello"));
  await harness.drained();
  assert.deepEqual(ch.texts(),["echo: hello"]);
  assert.deepEqual(order,[]);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,["started",...Array(60).fill("text"),"tool","tool","usage","text","completed"]);
  await harness.stop(1000);
});

test("messages are processed in order and replies delivered", async () => {
  const { harness, ch } = setup();
  await harness.submit(msg("one"));
  await harness.submit(msg("two"));
  await harness.drained();
  assert.deepEqual(ch.texts(), ["echo: one", "echo: two"]);
});

test("one runtime session per session key, resumed", async () => {
  const { harness, runtime } = setup();
  await harness.submit(msg("a", "@x", "k1"));
  await harness.submit(msg("b", "@x", "k1"));
  await harness.submit(msg("c", "@x", "k2"));
  await harness.drained();
  assert.deepEqual(runtime.opened, [
    { key: "k1", fresh: false },
    { key: "k2", fresh: false },
  ]);
});

test("reply-optional input gets the NO_REPLY hint", async () => {
  const { harness, runtime } = setup(() => NO_REPLY);
  await harness.submit({ ...msg("Build ist rot"), replyOptional: true });
  await harness.drained();
  assert.match(runtime.sessions.get("mem:room1")!.prompts[0], /^Build ist rot\n\n\(Not addressed to you[\s\S]*NO_REPLY/);
});

test("NO_REPLY stays silent", async () => {
  const { harness, ch } = setup(() => NO_REPLY);
  await harness.submit(msg("hi"));
  await harness.drained();
  assert.deepEqual(ch.sent, []);
});

test("busy mode steer injects into the running turn", async () => {
  const { harness, runtime } = setup();
  harness.busyMode = "steer";
  await harness.sessionFor("mem:room1");
  const release = runtime.sessions.get("mem:room1")!.hold();
  await harness.submit(msg("long task"));
  await new Promise((r) => setImmediate(r));
  await harness.submit(msg("also this"));
  release();
  await harness.drained();
  const s = runtime.sessions.get("mem:room1")!;
  assert.deepEqual(s.steered, ["also this"]);
  assert.deepEqual(s.prompts, ["long task"]);
});

test("explicit delivery mode overrides busy defaults", async () => {
  for (const [defaultMode, mode, shouldSteer] of [["queue", "steer", true], ["steer", "followUp", false], ["interrupt", "idle", false]] as const) {
    const { harness, runtime } = setup();
    harness.busyMode = defaultMode;
    await harness.sessionFor("mem:room1");
    const session = runtime.sessions.get("mem:room1")!;
    const release = session.hold();
    await harness.submit(msg("long task"));
    await new Promise((r) => setImmediate(r));
    await harness.submit({ ...msg("selected"), deliveryMode: mode });
    release();
    await harness.drained();
    assert.deepEqual(session.steered, shouldSteer ? ["selected"] : [], mode);
    assert.deepEqual(session.followUps, mode === "followUp" ? ["selected"] : [], mode);
    assert.deepEqual(session.prompts, mode === "idle" ? ["long task", "selected"] : ["long task"], mode);
  }
});

test("explicit followUp is handed to the native running session before idle input", async () => {
  const { harness, runtime } = setup();
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  const release = session.hold();
  await harness.submit(msg("running"));
  await new Promise((r) => setImmediate(r));
  await harness.submit({ ...msg("follow-up"), deliveryMode: "followUp" });
  await harness.submit({ ...msg("idle"), deliveryMode: "idle" });
  try {
    assert.deepEqual(session.followUps, ["follow-up"]);
    assert.deepEqual(session.steered, []);
    assert.deepEqual(session.prompts, ["running"]);
  } finally {
    release();
    await harness.drained();
  }
  assert.deepEqual(session.prompts, ["running", "idle"]);
});

test("explicit Workspace steering reaches the active prompt without waiting for topic labeling", async () => {
  const runtime = new FakeRuntime();
  const labelCalls: string[] = [];
  const harness = new Harness({ runtime, busyMode: "queue", log: () => {},
    topicLabeler: async text => { labelCalls.push(text); return ["classified"]; },
  });
  harness.addChannel(new MemoryChannel());
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  const release = session.hold();
  try {
    await harness.accept(msg("running #active"));
    await new Promise(resolve => setImmediate(resolve));
    await harness.accept({ ...msg("change direction"), deliveryMode: "steer" });
    assert.deepEqual(session.steered, ["change direction"]);
    assert.deepEqual(session.prompts, ["running #active"]);
    assert.deepEqual(labelCalls, []);
  } finally {
    release();
    await harness.drained();
  }
  assert.deepEqual(session.prompts, ["running #active"]);
  await harness.accept({ ...msg("start from idle"), deliveryMode: "steer" });
  await harness.drained();
  assert.deepEqual(labelCalls, ["start from idle"]);
});

test("explicit followUp and idle override background yield and steer default", async () => {
  for (const mode of ["followUp", "idle"] as const) {
    const { harness, runtime } = setup();
    harness.busyMode = "steer";
    await harness.sessionFor("mem:room1");
    const session = runtime.sessions.get("mem:room1")!;
    const release = session.hold();
    await harness.submit({ ...msg("background"), source: "loop" });
    await new Promise((r) => setImmediate(r));
    await harness.submit({ ...msg("selected"), deliveryMode: mode });
    assert.deepEqual(session.steered, [], mode);
    assert.deepEqual(session.prompts, ["background"], mode);
    release();
    await harness.drained();
    assert.deepEqual(session.followUps, mode === "followUp" ? ["selected"] : [], mode);
    assert.deepEqual(session.prompts, mode === "idle" ? ["background", "selected"] : ["background"], mode);
  }
});

for (const mode of ["steer", "followUp"] as const) {
  test(`explicit ${mode} pre-delivery rejection remains rejected after restoration`, async () => {
    const { harness, runtime, ch } = setup();
    let received = 0;
    ch.received = async () => { received++; };
    let snapshots: ReturnType<Harness["snapshotSessions"]> = [];
    let seen: string[] = [];
    harness.onStateChange = async () => { snapshots = structuredClone(harness.snapshotSessions()); seen = harness.seenIds(); };
    await harness.sessionFor("mem:room1");
    const session = runtime.sessions.get("mem:room1")!;
    let calls = 0;
    if (mode === "steer") session.steer = async () => { calls++; throw new PreDeliveryError("native rejected"); };
    else session.followUp = async () => { calls++; throw new PreDeliveryError("native rejected"); };
    const release = session.hold();
    try {
      await harness.submit(msg("running"));
      await new Promise(resolve => setImmediate(resolve));
      const input = { ...msg("rejected"), id: `reject-${mode}`, deliveryMode: mode };
      await assert.rejects(harness.accept(input), /native rejected/);
      assert.equal(received, 0);
      assert.equal(harness.state("mem:room1").heldRecoveryInputs?.length ?? 0, 0);
      assert.equal(harness.state("mem:room1").queue.length, 0);
      await assert.rejects(harness.accept({ ...input }), /native rejected/);
      const restored = setup();
      restored.harness.restoreSessions(snapshots);
      restored.harness.restoreSeen(seen);
      await assert.rejects(restored.harness.accept({ ...input }), /native rejected/);
      assert.equal(calls, 1);
      assert.deepEqual(restored.harness.pendingInputs(), []);
      assert.deepEqual(session.prompts, ["running"]);
    } finally { release(); await harness.drained(); }
  });
}

for (const mode of ["steer", "followUp"] as const) {
  for (const result of ["success", "rejected", "uncertain"] as const) {
    test(`concurrent duplicate waits for ${mode} ${result} admission`, async () => {
      const { harness, runtime } = setup();
      await harness.sessionFor("mem:room1");
      const session = runtime.sessions.get("mem:room1")!;
      const releaseSession = session.hold();
      let releaseNative!: () => void;
      let entered!: () => void;
      const nativeEntered = new Promise<void>(resolve => { entered = resolve; });
      const nativeGate = new Promise<void>(resolve => { releaseNative = resolve; });
      let calls = 0;
      const native = async () => {
        calls++; entered(); await nativeGate;
        if (result === "rejected") throw new PreDeliveryError("native rejected");
        if (result === "uncertain") throw Error("uncertain native delivery");
      };
      if (mode === "steer") session.steer = native; else session.followUp = native;
      try {
        await harness.submit(msg("running"));
        await new Promise(resolve => setImmediate(resolve));
        const input = { ...msg("selected"), id: `concurrent-${mode}-${result}`, deliveryMode: mode };
        const original = harness.accept(input);
        // Attach rejection handlers before releasing the deterministic native gate.
        const originalResult = original.then(() => "ok", e => e.message as string);
        await nativeEntered;
        let settled = false;
        const duplicateResult = harness.accept({ ...input }).then(() => "ok", e => e.message as string).finally(() => { settled = true; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false);
        // Force eviction while the duplicate is suspended on the original admission.
        for (let i = 0; i <= Harness.SEEN_MAX; i++) harness["seen"].mark(`pressure-${i}`);
        assert.equal(harness["seen"].has(input.id), false);
        releaseNative();
        // An uncertain native effect is durably held and admitted, not retried.
        const expected = result === "rejected" ? "native rejected" : "ok";
        assert.equal(await originalResult, expected);
        assert.equal(await duplicateResult, expected);
        assert.equal(calls, 1);
        if (result === "rejected") await assert.rejects(harness.accept({ ...input }), /native rejected/);
        if (result === "uncertain") assert.equal(harness.state("mem:room1").heldRecoveryInputs?.length, 1);
      } finally { releaseNative(); releaseSession(); await harness.drained(); }
    });
  }
}

test("overlapping multipart delivery waits before admitting only fresh parts", async () => {
  const { harness, runtime } = setup();
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  const releaseSession = session.hold();
  let releaseNative!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { releaseNative = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const delivered: string[] = [];
  session.followUp = async text => { delivered.push(text); if (delivered.length === 1) { entered(); await gate; } };
  try {
    await harness.submit(msg("running"));
    await new Promise(resolve => setImmediate(resolve));
    const first = { ...msg("first"), id: "part-a", parts: [{ id: "part-a", text: "first" }], deliveryMode: "followUp" as const };
    const original = harness.accept(first);
    await started;
    const overlap = harness.accept({ ...first, parts: [{ id: "part-a", text: "first" }, { id: "part-b", text: "second" }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(delivered, ["first"]);
    for (let i = 0; i <= Harness.SEEN_MAX; i++) harness["seen"].mark(`pressure-${i}`);
    assert.equal(harness["seen"].has("part-a"), false);
    releaseNative();
    await Promise.all([original, overlap]);
    assert.deepEqual(delivered, ["first", "second"]);
  } finally { releaseNative(); releaseSession(); await harness.drained(); }
});

test("a native followUp failure with uncertain effect is not replayed as a new prompt", async () => {
  const { harness, runtime } = setup();
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  const release = session.hold();
  await harness.submit(msg("running"));
  await new Promise((r) => setImmediate(r));
  let calls = 0;
  session.followUp = async () => { calls++; throw Error("uncertain native delivery"); };
  try {
    await harness.submit({ ...msg("uncertain"), deliveryMode: "followUp" }).catch(() => {});
  } finally {
    release();
    await harness.drained();
  }
  assert.equal(calls, 1);
  assert.deepEqual(session.prompts, ["running"]);
});

test("restoring an attempted native followUp holds it without replay", async () => {
  const { harness, runtime } = setup();
  const input = { ...msg("uncertain"), deliveryMode: "followUp" as const, nativeFollowUpAttempted: true };
  harness.restorePending([input]);
  await harness.drained();
  assert.equal(runtime.sessions.get("mem:room1")?.prompts.length ?? 0, 0);
  assert.equal(runtime.sessions.get("mem:room1")?.followUps.length ?? 0, 0);
  assert.equal(harness.state("mem:room1").heldRecoveryInputs?.[0]?.text, "uncertain");
});

test("explicit channel delivery is rejected before acceptance during an isolated API or literal turn", async () => {
  for (const kind of ["api", "literal"] as const) {
    for (const mode of ["steer", "followUp"] as const) {
      const { harness, runtime, ch } = setup();
      let received = 0;
      ch.received = async () => { received++; };
      await harness.sessionFor("mem:room1");
      const session = runtime.sessions.get("mem:room1")!;
      const release = session.hold();
      const input = { ...msg("selected"), id: `isolated-${kind}-${mode}`, deliveryMode: mode };
      try {
        const running = kind === "api" ? { ...msg("running"), source: "api" as const } : { ...msg("running"), literal: true };
        await harness.submit(running);
        await new Promise(resolve => setImmediate(resolve));
        for (let attempt = 0; attempt < 2; attempt++)
          await assert.rejects(harness.accept({ ...input }), (err: unknown) => err instanceof PreDeliveryError && err.code === "PRE_DELIVERY_REJECTED" && /isolated API or literal turn/.test(err.message));
        assert.equal(received, 0);
        assert.equal(harness.seenIds().includes(input.id), false);
        assert.equal(harness.pendingInputs().some(pending => pending.id === input.id), false);
        assert.deepEqual(session.prompts, ["running"]);
        assert.deepEqual(session.steered, []);
        assert.deepEqual(session.followUps, []);
        assert.equal(harness.state("mem:room1").heldRecoveryInputs?.length ?? 0, 0);
        assert.equal(harness.state("mem:room1").queue.length, 0);
      } finally { release(); await harness.drained(); }
      assert.deepEqual(session.prompts, ["running"]);
      await harness.accept({ ...input });
      await harness.drained();
      assert.deepEqual(session.prompts, ["running", "selected"]);
      assert.equal(received, 1);
    }
  }
});

test("explicit delivery starts a new idle conversation", async () => {
  for (const mode of ["steer", "followUp"] as const) {
    const { harness, runtime } = setup();
    await harness.submit({ ...msg("first"), deliveryMode: mode });
    await harness.drained();
    assert.deepEqual(runtime.sessions.get("mem:room1")?.prompts, ["first"]);
    assert.equal(harness.state("mem:room1").heldRecoveryInputs?.length ?? 0, 0);
  }
});

test("literal input stays a separate turn and a handled slash command precedes mode routing", async () => {
  const { harness, runtime } = setup();
  let commands = 0;
  harness.commandHandler = async () => { commands++; return true; };
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  const release = session.hold();
  try {
    await harness.submit(msg("running"));
    await new Promise(resolve => setImmediate(resolve));
    await harness.submit({ ...msg("/stop"), deliveryMode: "followUp" });
    await harness.submit({ ...msg("/literal"), literal: true, deliveryMode: "followUp" });
    assert.equal(commands, 1);
    assert.deepEqual(session.followUps, []);
    assert.deepEqual(session.prompts, ["running"]);
  } finally { release(); await harness.drained(); }
  assert.deepEqual(session.prompts, ["running", "/literal"]);
});

test("turn settlement waits for an in-flight steer handoff", async () => {
  const { harness, runtime } = setup();
  harness.busyMode = "steer";
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  const releasePrompt = session.hold();
  const entered = Promise.withResolvers<void>();
  const handler = Promise.withResolvers<void>();
  session.steer = async () => { entered.resolve(); await handler.promise; };
  await harness.submit(msg("running"));
  await new Promise(resolve => setImmediate(resolve));
  const submission = harness.submit(msg("steering"));
  try {
    await entered.promise;
    releasePrompt();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.sessions.get("mem:room1")?.current?.text, "running");
  } finally {
    releasePrompt();
    handler.resolve();
    await submission;
    await harness.drained();
  }
  assert.deepEqual(session.prompts, ["running"]);
});

test("turn settlement waits for an in-flight native followUp handler", async () => {
  const { harness, runtime } = setup();
  await harness.sessionFor("mem:room1");
  const session = runtime.sessions.get("mem:room1")!;
  const releasePrompt = session.hold();
  let releaseHandler!: () => void;
  const handlerGate = new Promise<void>(resolve => { releaseHandler = resolve; });
  let calls = 0;
  session.followUp = async () => { calls++; await handlerGate; return "handled"; };
  await harness.submit(msg("running"));
  await new Promise(resolve => setImmediate(resolve));
  const submission = harness.submit({ ...msg("follow-up"), deliveryMode: "followUp" });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    releasePrompt();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(session.prompts, ["running"]);
  } finally {
    releasePrompt();
    releaseHandler();
    await submission;
    await harness.drained();
  }
  assert.deepEqual(session.prompts, ["running"]);
});

test("pause holds the queue, resume continues in order", async () => {
  const { harness, ch } = setup();
  harness.paused = true;
  await harness.submit(msg("one"));
  await harness.submit(msg("two"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ch.sent, []);
  harness.resume();
  await harness.drained();
  assert.deepEqual(ch.texts(), ["echo: one", "echo: two"]);
});

test("tick: heartbeat re-enters idle session when due", async () => {
  const { harness, runtime } = setup(() => NO_REPLY);
  const s = harness.state("mem:room1");
  s.replyTo = { channel: "mem", target: "room1" };
  s.heartbeat = { prompt: "check inbox", everyMs: 60_000, nextAt: 1_000, paused: false };
  await harness.tick(500);
  await harness.drained();
  assert.equal(runtime.sessions.size, 0, "not yet due");
  await harness.tick(1_000);
  await harness.drained();
  assert.match(runtime.sessions.get("mem:room1")!.prompts[0], /^check inbox/);
  assert.equal(s.heartbeat.nextAt, 61_000);
});

test("tick: /loop with --times stops after N runs", async () => {
  const { harness, runtime } = setup();
  const s = harness.state("mem:room1");
  s.replyTo = { channel: "mem", target: "room1" };
  s.loop = { prompt: "ping", everyMs: 10, nextAt: 0, paused: false, remaining: 2 };
  await harness.tick(0);
  await harness.drained();
  await harness.tick(10);
  await harness.drained();
  await harness.tick(20);
  await harness.drained();
  assert.equal(runtime.sessions.get("mem:room1")!.prompts.length, 2);
  assert.equal(s.loop, undefined);
});

test("goal continues on ticks until GOAL_DONE", async () => {
  let n = 0;
  const { harness, ch } = setup(() => (++n >= 3 ? "finished GOAL_DONE" : `step ${n}`));
  const s = harness.state("mem:room1");
  s.replyTo = { channel: "mem", target: "room1" };
  s.goal = { text: "ship it", criteria: [], paused: false, turns: 0 };
  for (let i = 0; i < 5; i++) {
    await harness.tick(i);
    await harness.drained();
  }
  assert.equal(s.goal, undefined);
  assert.deepEqual(ch.texts(), ["step 1", "step 2", "finished"]);
});

test("goal pauses when blocked", async () => {
  const { harness, ch } = setup(() => "need a token GOAL_BLOCKED");
  const s = harness.state("mem:room1");
  s.replyTo = { channel: "mem", target: "room1" };
  s.goal = { text: "deploy", criteria: [], paused: false, turns: 0 };
  await harness.tick(0);
  await harness.drained();
  assert.equal(s.goal?.paused, true);
  assert.match(ch.texts()[0], /need a token[\s\S]*Goal paused/);
});

test("runtime errors are reported, loop keeps going", async () => {
  const { harness, ch } = setup((t) => {
    if (t === "boom") throw new Error("model down");
    return `ok ${t}`;
  });
  await harness.submit(msg("boom"));
  await harness.submit(msg("next"));
  await harness.drained();
  assert.deepEqual(ch.texts(), ["⚠️ model down", "ok next"]);
  assert.equal(ch.sent[0]!.meta?.outcome, "failed", "interactive channels receive failure styling metadata too");
  assert.equal(ch.sent[1]!.meta?.outcome, undefined);
});

test("steered input stays in the inbox until the turn finishes", async () => {
  const { harness, runtime } = setup();
  harness.busyMode = "steer";
  await harness.sessionFor("mem:room1");
  const release = runtime.sessions.get("mem:room1")!.hold();
  await harness.submit(msg("long task"));
  await new Promise((r) => setImmediate(r));
  await harness.submit(msg("also this"));
  assert.deepEqual(harness.pendingInputs().map((i) => i.text), ["long task", "also this"]);
  release();
  await harness.drained();
  assert.deepEqual(harness.pendingInputs(), []);
});

test("steered channel input reaches the runtime only after it is durable", async () => {
  const { harness, runtime } = setup();
  harness.busyMode = "steer";
  await harness.sessionFor("mem:room1");
  const release = runtime.sessions.get("mem:room1")!.hold();
  await harness.submit(msg("long task"));
  await new Promise((r) => setImmediate(r));
  harness.onStateChange = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(harness.accept({ ...msg("also this"), id: "$s1" }), /disk full/);
  assert.deepEqual(runtime.sessions.get("mem:room1")!.steered, []);
  assert.deepEqual(harness.pendingInputs().map((i) => i.text), ["long task"]);
  harness.onStateChange = async () => {};
  release();
  await harness.drained();
});

test("steered input arriving as the turn ends becomes the next turn", async () => {
  const { harness, runtime } = setup();
  harness.busyMode = "steer";
  await harness.sessionFor("mem:room1");
  const release = runtime.sessions.get("mem:room1")!.hold();
  await harness.submit(msg("long task"));
  await new Promise((r) => setImmediate(r));
  let persist!: () => void;
  let blocked = true;
  harness.onStateChange = () => (blocked ? new Promise<void>((r) => (persist = r)) : undefined);
  const accepting = harness.accept({ ...msg("late follow-up"), id: "$late" });
  await new Promise((r) => setImmediate(r));
  blocked = false;
  release(); // original prompt finishes while the steering save is pending
  await new Promise((r) => setImmediate(r));
  persist();
  await accepting;
  await harness.drained();
  const s = runtime.sessions.get("mem:room1")!;
  assert.deepEqual(s.steered, []);
  assert.deepEqual(s.prompts, ["long task", "late follow-up"]);
  assert.deepEqual(harness.pendingInputs(), []);
});

test("cron/API input does not start before it is in the saved inbox", async () => {
  const { harness, runtime } = setup();
  let persist!: () => void;
  let snapshot: string[] = [];
  harness.onStateChange = () => {
    snapshot = harness.pendingInputs().map((i) => i.text);
    return new Promise<void>((r) => (persist = r));
  };
  harness.enqueue({ sessionKey: "cron:daily", text: "report", source: "cron" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(runtime.sessions.get("cron:daily")?.prompts ?? [], []);
  assert.deepEqual(snapshot, ["report"]);
  harness.onStateChange = async () => {};
  persist();
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("cron:daily")!.prompts, ["report"]);
});

test("steering input is in every snapshot while the turn ends concurrently", async () => {
  const { harness, runtime } = setup();
  harness.busyMode = "steer";
  await harness.sessionFor("mem:room1");
  const release = runtime.sessions.get("mem:room1")!.hold();
  await harness.submit(msg("long task"));
  await new Promise((r) => setImmediate(r));
  const snapshots: string[][] = [];
  let persist!: () => void;
  let first = true;
  harness.onStateChange = () => {
    snapshots.push(harness.pendingInputs().map((i) => i.text));
    if (first) {
      first = false;
      return new Promise<void>((r) => (persist = r));
    }
  };
  const accepting = harness.accept({ ...msg("follow-up"), id: "$f" });
  await new Promise((r) => setImmediate(r));
  release();
  await new Promise((r) => setTimeout(r, 5));
  persist();
  await accepting;
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["long task", "follow-up"]);
  // Every snapshot up to its completion contains the follow-up; afterwards the inbox is empty.
  const firstEmpty = snapshots.findIndex((snap) => !snap.includes("follow-up"));
  assert.ok(firstEmpty > 0, JSON.stringify(snapshots));
  for (const snap of snapshots.slice(firstEmpty)) assert.deepEqual(snap, [], JSON.stringify(snapshots));
});

test("a default steer with an uncertain failure is held without replay", async () => {
  const { harness, runtime } = setup();
  harness.busyMode = "steer";
  await harness.sessionFor("mem:room1");
  const fake = runtime.sessions.get("mem:room1")!;
  const release = fake.hold();
  let calls = 0;
  fake.steer = async () => {
    calls++;
    throw new Error("runtime refused");
  };
  try {
    await harness.submit(msg("long task"));
    await new Promise((r) => setImmediate(r));
    await harness.accept({ ...msg("follow-up"), id: "$f2" });
    assert.equal(harness.state("mem:room1").heldRecoveryInputs?.[0]?.text, "follow-up");
    assert.equal(harness.state("mem:room1").queue.length, 0);
  } finally {
    release();
    await harness.drained();
  }
  assert.deepEqual(fake.prompts, ["long task"]);
  await harness.accept({ ...msg("follow-up"), id: "$f2" }); // redelivery is deduplicated
  await harness.drained();
  assert.equal(calls, 1);
  assert.equal(harness.state("mem:room1").heldRecoveryInputs?.[0]?.text, "follow-up");
  assert.deepEqual(fake.prompts, ["long task"]);
});

test("submit() of an API input does not run before its inbox save", async () => {
  const { harness, runtime } = setup();
  let persist!: () => void;
  harness.onStateChange = () => new Promise<void>((r) => (persist = r));
  await harness.submit({ sessionKey: "api:x", text: "do it", source: "api" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(runtime.sessions.get("api:x")?.prompts ?? [], []);
  harness.onStateChange = async () => {};
  persist();
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("api:x")!.prompts, ["do it"]);
});

test("a permanently rejected reply is parked and the session continues", async () => {
  const parked: string[] = [];
  const runtime = new FakeRuntime();
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", log: () => {}, parkUndeliverable: async (e) => void parked.push(e.text) });
  const ch = new MemoryChannel();
  harness.addChannel(ch);
  let reject = true;
  const realSend = ch.send.bind(ch);
  ch.send = async (to, text) => {
    if (reject) {
      reject = false;
      throw new PermanentDeliveryError("HTTP 403");
    }
    return realSend(to, text);
  };
  await harness.submit(msg("eins"));
  await harness.drained();
  await harness.submit(msg("zwei"));
  await harness.drained();
  assert.equal(parked.length, 1);
  assert.equal(ch.texts().length, 1);
  assert.equal(harness.outboxEntries().length, 0);
});

test("completion-save failure does not re-run the turn; reply waits until saved", async () => {
  const { harness, runtime, ch } = setup();
  let fail = true;
  harness.onStateChange = async () => {
    if (fail) throw new Error("disk full");
  };
  await harness.submit(msg("one"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ch.texts(), []); // not sent before the transition is durable
  fail = false;
  harness.enqueue(msg("two"));
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["one", "two"]);
  assert.deepEqual(ch.texts(), ["echo: one", "echo: two"]);
});

test("failed reply stays in the outbox and is resent before later input, turn not re-run", async () => {
  const { harness, runtime, ch } = setup();
  harness.onStateChange = async () => {};
  const send = ch.send.bind(ch);
  let fail = true;
  ch.send = async (to, text) => {
    if (fail) {
      fail = false;
      throw new Error("homeserver unavailable");
    }
    await send(to, text);
  };

  await harness.submit(msg("one"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(harness.pendingInputs(), []);
  assert.deepEqual(harness.outboxEntries().map((e) => e.text), ["echo: one"]);

  harness.enqueue(msg("two"));
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["one", "two"]);
  assert.deepEqual(ch.texts(), ["echo: one", "echo: two"]);
  assert.deepEqual(harness.outboxEntries(), []);
});

test("tick retries a failed reply without further input", async () => {
  const { harness, runtime, ch } = setup();
  const send = ch.send.bind(ch);
  let fail = true;
  ch.send = async (to, text) => {
    if (fail) throw new Error("homeserver unavailable");
    await send(to, text);
  };
  await harness.submit(msg("one"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ch.texts(), []);
  fail = false;
  await harness.tick();
  await harness.drained();
  assert.deepEqual(ch.texts(), ["echo: one"]);
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["one"]);
});

test("restored outbox is delivered after release without running a turn", async () => {
  const { harness, runtime, ch } = setup();
  harness.restoreOutbox([{ sessionKey: "mem:room1", to: ROOM, text: "late reply" }]);
  harness.enqueue(msg("startup"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ch.texts(), []); // held until channels are up
  harness.releaseRestored();
  await harness.drained();
  assert.deepEqual(ch.texts(), ["late reply", "echo: startup"]);
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["startup"]);
});

test("accepted channel input is persisted before its turn starts", async () => {
  const { harness, runtime } = setup();
  let release!: () => void;
  const saved = new Promise<void>((resolve) => (release = resolve));
  harness.onStateChange = () => saved;
  const accepted = harness.accept({ ...msg("durable first"), id: "$durable" });
  await new Promise((r) => setImmediate(r));
  assert.equal(runtime.sessions.size, 0);
  assert.deepEqual(harness.pendingInputs().map((input) => input.text), ["durable first"]);
  release();
  await accepted;
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["durable first"]);
});

test("approval previews never include arbitrary argument values", () => {
  const secret = "unrecognized-credential-value";
  const preview = approvalPreview("bash", { command: `deploy --credential ${secret}`, cwd: "/private/project" });
  assert.equal(preview, "shell action: custom command; arguments hidden");
  assert.ok(!preview.includes(secret));
  assert.ok(!preview.includes("/private/project"));
  assert.equal(approvalPreview("write", { path: "src/config.ts", content: secret }), 'path: "src/config.ts"');
});

// ---------------------------------------------------------------- API runs (per-turn options)

function apiRun(id: string, text: string, sessionKey = "api:s1"): import("../src/types.js").Inbound {
  return {
    id,
    sessionKey,
    text,
    source: "api",
    replyTo: { channel: "mem", target: id },
    turn: { instructions: "be terse", model: "p/m", thinking: "high" },
  };
}

test("API run: turn options reach the runtime, events reach the channel, result always delivered", async () => {
  const { harness, runtime, ch } = setup(() => NO_REPLY);
  ch.streams = true;
  await harness.accept(apiRun("r1", "do it"));
  await harness.drained();
  const s = runtime.sessions.get("api:s1")!;
  assert.match(s.options[0].instructions!, /^be terse\n/);
  assert.match(s.options[0].instructions!, /20 consecutive stalled or unevidenced attempts/);
  assert.equal(s.options[0].model, "p/m");
  assert.equal(s.options[0].thinking, "high");
  assert.deepEqual(ch.events.map((e) => [e.to.target, e.event.type]), [["r1", "text"]]);
  // NO_REPLY still finishes the run (empty result), and the run address is not the session's.
  assert.deepEqual(ch.sent.map((x) => [x.to.target, x.text, x.meta?.outcome]), [["r1", "", undefined]]);
  assert.equal(harness.state("api:s1").replyTo, undefined);
});

test("API run: runtime failure is delivered with outcome failed", async () => {
  const { harness, ch } = setup(() => {
    throw new Error("model down");
  });
  await harness.accept(apiRun("r1", "x"));
  await harness.drained();
  assert.equal(ch.sent[0].meta?.outcome, "failed");
  assert.match(ch.sent[0].text, /model down/);
});

test("cancel: queued run sends both the cancellation reply and input status without running", async () => {
  const { harness, runtime, ch } = setup();
  const statuses: string[] = [];
  Object.assign(ch, { inputStatus: async (_to: unknown, id: string, state: string) => { statuses.push(`${id}:${state}`); } });
  await harness.sessionFor("api:s1");
  const release = runtime.sessions.get("api:s1")!.hold();
  await harness.accept(apiRun("r1", "first"));
  await harness.accept(apiRun("r2", "second"));
  assert.equal(await harness.cancel("api:s1", "r2"), "queued");
  release();
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("api:s1")!.prompts, ["first"]);
  assert.deepEqual(ch.sent.map((x) => [x.to.target, x.meta?.outcome]), [["r2", "cancelled"], ["r1", undefined]]);
  assert.deepEqual(statuses.filter(status => status.startsWith("r2:")), ["r2:accepted", "r2:cancelled"]);
  assert.deepEqual(harness.pendingInputs(), []);
});

test("a failed input-status sink does not block the durable reply or the next turn", async () => {
  const { harness, runtime, ch } = setup();
  const statuses: string[] = [];
  Object.assign(ch, { inputStatus: async (_to: unknown, id: string, state: string) => {
    statuses.push(`${id}:${state}`);
    throw Error("status sink offline");
  } });
  await harness.accept(apiRun("r1", "first"));
  await harness.accept(apiRun("r2", "second"));
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("api:s1")!.prompts, ["first", "second"]);
  assert.deepEqual(ch.sent.map(reply => reply.to.target), ["r1", "r2"]);
  assert.ok(statuses.includes("r1:completed"));
  assert.ok(statuses.includes("r2:completed"));
});

test("cancel: running run is aborted and finishes as cancelled; unknown id is false", async () => {
  const { harness, runtime, ch } = setup();
  await harness.sessionFor("api:s1");
  runtime.sessions.get("api:s1")!.hold();
  await harness.accept(apiRun("r1", "long"));
  await new Promise((r) => setImmediate(r));
  assert.equal(await harness.cancel("api:s1", "nope"), false);
  assert.equal(await harness.cancel("api:s1", "r1"), "running");
  await harness.drained();
  assert.equal(runtime.sessions.get("api:s1")!.aborted, 1);
  assert.deepEqual(ch.sent.map((x) => [x.to.target, x.meta?.outcome]), [["r1", "cancelled"]]);
});

test("cancel: run stopped while its runtime session is still opening never starts", async () => {
  const { harness, runtime, ch } = setup();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const open = runtime.open.bind(runtime);
  runtime.open = async (key, options) => {
    await gate;
    return open(key, options);
  };
  await harness.accept(apiRun("r1", "work"));
  await new Promise((r) => setImmediate(r));
  assert.equal(await harness.cancel("api:s1", "r1"), "running");
  release();
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("api:s1")!.prompts, []);
  assert.deepEqual(ch.sent.map((x) => [x.to.target, x.text, x.meta?.outcome]), [["r1", "", "cancelled"]]);
});

test("restored input that keeps getting interrupted is given up with a failed reply", async () => {
  const { harness, runtime, ch } = setup();
  const input = { ...msg("build everything"), started: true, replays: 3 };
  const queued = { ...msg("next"), replays: 3 }; // never ran in the crashed process: not charged
  harness.restorePending([input, queued]);
  assert.equal(input.replays, 4);
  assert.equal(queued.replays, 3);
  harness.releaseRestored();
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["next"]);
  assert.equal(ch.sent[0]!.meta?.outcome, "failed");
  assert.match(ch.sent[0]!.text, /interrupted 4 times/);
  assert.deepEqual(ch.texts().slice(1), ["echo: next"]);
});

test("a running turn is marked started durably; restore charges only that input", async () => {
  const { harness, runtime } = setup();
  const saves: Array<Array<{ text: string; started?: boolean }>> = [];
  harness.onStateChange = async () => void saves.push(harness.pendingInputs().map((i) => ({ text: i.text, started: i.started })));
  await harness.sessionFor("mem:room1");
  const release = runtime.sessions.get("mem:room1")!.hold();
  await harness.submit(msg("crashes"));
  await harness.submit(msg("waits"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(saves.at(-1), [{ text: "crashes", started: true }, { text: "waits", started: undefined }]);
  // Simulated crash: what was saved last is restored into a fresh harness.
  const restored = harness.pendingInputs().map((i) => structuredClone(i));
  release();
  await harness.drained();
  const next = setup();
  next.harness.restorePending(restored);
  assert.deepEqual(restored.map((i) => [i.text, i.replays, i.started]), [["crashes", 1, undefined], ["waits", undefined, undefined]]);
  next.harness.releaseRestored();
  await next.harness.drained();
  assert.deepEqual(next.ch.texts(), ["echo: crashes", "echo: waits"]);
});

test("a turn does not start while its start checkpoint cannot be saved", async () => {
  const { harness, runtime } = setup();
  let fail = true;
  await harness.submit(msg("careful"));
  harness.onStateChange = async () => {
    if (fail) throw new Error("disk full");
  };
  await harness.submit(msg("careful"));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(runtime.sessions.get("mem:room1")?.prompts ?? [], ["careful"]);
  assert.deepEqual(harness.pendingInputs().map((i) => [i.text, i.started]), [["careful", undefined]]);
  fail = false;
  await harness.tick();
  await harness.drained();
  assert.deepEqual(runtime.sessions.get("mem:room1")!.prompts, ["careful", "careful"]);
});

test("completion fallback is invoked with a live signal and queues one durable follow-up", async () => {
  let checks = 0, saves = 0, turns = 0;
  const runtime = new FakeRuntime(() => ++turns === 1 ? "Tests remain unfinished" : "Finished");
  const h = new Harness({ runtime, tickMs: 60000, completionCheck: async (_input, _reply, signal) => {
    assert.equal(signal.aborted, false); checks++;
    return checks === 1 ? { state: "continue", next: "Run remaining tests" } : undefined;
  } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => { saves++; };
  await h.submit(msg("Finish tests")); await h.drained();
  assert.equal(checks, 2); assert.equal(turns, 2); assert.ok(saves > 0);
  await h.stop(1000);
});

test('bound dispatcher discussion never spawns a second completion loop', async () => {
  let turns=0, checks=0;
  const h=new Harness({runtime:new FakeRuntime(()=>{turns++;return 'Here is the explanation.'}),tickMs:60000,
    completionCheck:async()=>++checks===1?{state:'continue',next:'check the same assignment again'}:undefined});
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};
  await h.submit({...msg('Why is access required?'),dispatchDialog:{id:'11111111-2222-4333-8444-555555555555',ref:'a'.repeat(64),kind:'clarification'}});
  await h.drained();assert.equal(turns,1);assert.equal(checks,0);assert.equal(h.state('mem:room1').queue.length,0);
  assert.equal(h.state('mem:room1').tasks?.length??0,0);await h.stop(1000);
});
test("completion result cannot override a pause arriving during assessment", async () => {
  let turns = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { turns++; return "unfinished"; }), tickMs: 60000,
    completionCheck: async () => { h.paused = true; return { state: "continue", next: "do more" }; } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  await h.submit(msg("authorized task"));
  for (let i=0;i<100 && h.state("mem:room1").running;i++) await new Promise(r=>setTimeout(r,1));
  assert.equal(turns,1); assert.equal(h.state("mem:room1").queue.length,0);
  await h.stop(1000);
});

test("chat completion anchor survives generated follow-ups without using assistant text", async () => {
  let count = 0; const anchors: unknown[] = [];
  const h = new Harness({ runtime: new FakeRuntime(() => "unfinished"), tickMs: 60000, completionCheck: async input => {
    anchors.push(input.completionAnchor);
    return ++count === 1 ? {state:"continue",next:"remaining test"} : undefined;
  } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  await h.submit(msg("Implement approved feature")); await h.drained();
  assert.equal(anchors.length,2); assert.deepEqual(anchors[0],anchors[1]);
  assert.equal((anchors[0] as {task:string}).task,"Implement approved feature"); await h.stop(1000);
});


test("stop during completion assessment records cancellation, not success", async () => {
  let entered!: () => void;
  const assessing = new Promise<void>(resolve => { entered = resolve; });
  const statuses: string[] = [], captured: string[] = [];
  const h = new Harness({ runtime: new FakeRuntime(() => "unfinished"), tickMs: 60000,
    memory: { recall: async () => "", capture: async turn => { captured.push(turn.outcome!); } },
    completionCheck: async (_input, _reply, signal) => {
      entered();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { state: "continue", next: "must not run" };
    },
  });
  const ch = new MemoryChannel();
  Object.assign(ch, { turnStatus: async (_to: unknown, _input: unknown, status: string) => { statuses.push(status); } });
  h.addChannel(ch); h.onStateChange = async () => {};
  try {
    await h.submit(msg("Implement task")); await assessing;
    await h.stopConversation("mem:room1"); await h.drained();
    assert.deepEqual(statuses, ["started", "cancelled"]);
    assert.deepEqual(captured, ["cancelled"]);
    assert.equal(ch.sent.at(-1)?.meta?.outcome, "cancelled");
    assert.equal(h.state("mem:room1").queue.length, 0);
    assert.equal(h.state("mem:room1").cancelling, undefined);
  } finally { await h.stop(1000); }
});


for (const boundary of ["capture", "telemetry"] as const) {
  test(`stop during ${boundary} cancels final reply without repeating capture`, async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(r => { enter = r; });
    const gate = new Promise<void>(r => { release = r; });
    let captures = 0;
    const statuses: string[] = [];
    const h = new Harness({ runtime: new FakeRuntime(() => "done"), tickMs: 60000,
      memory: { recall: async () => "", capture: async () => {
        captures++; if (boundary === "capture") { enter(); await gate; }
      } },
    });
    const ch = new MemoryChannel();
    Object.assign(ch, { editableProgress: true,
      turnStatus: async (_to: unknown, _input: unknown, status: string) => {
        statuses.push(status);
        if (boundary === "telemetry" && status === "completed") { enter(); await gate; }
      },
    });
    h.addChannel(ch); h.onStateChange = async () => {};
    try {
      await h.submit(msg("work")); await entered;
      await h.stopConversation("mem:room1"); release(); await h.drained();
      assert.equal(ch.sent.at(-1)?.meta?.outcome, "cancelled");
      assert.equal(statuses.at(-1), "cancelled");
      if (boundary === "capture") assert.ok(!statuses.includes("completed"));
      assert.equal(captures, 1);
      assert.equal(h.state("mem:room1").cancelling, undefined);
      assert.equal(h.state("mem:room1").queue.length, 0);
    } finally { release(); await h.stop(1000); }
  });
}


test("completion deadline survives delayed capture and prevents follow-up execution", async () => {
  let now = 1000, turns = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { turns++; return "unfinished"; }), tickMs:60000, now:()=>now,
    completionCheck: async () => ({state:"continue",next:"remaining work",expiresAt:2000}),
    memory: {recall:async()=>"",capture:async()=>{now=3000;}},
  });
  const ch=new MemoryChannel(); h.addChannel(ch);h.onStateChange=async()=>{};
  try {
    await h.submit(msg("authorized task"));await h.drained();
    assert.equal(turns,1);
    assert.equal(h.state("mem:room1").cancelling,undefined);
  } finally {await h.stop(1000);}
});

test("restored continuation expiry is rechecked after asynchronous setup", async () => {
  let now=1000, turns=0;
  const h=new Harness({runtime:new FakeRuntime(()=>{turns++;return "must not run";}),tickMs:60000,now:()=>now,
    memory:{recall:async()=>{now=3000;return "";},capture:async()=>{}},
  });
  const ch=new MemoryChannel();h.addChannel(ch);h.onStateChange=async()=>{};
  try {
    await h.submit({...msg("restored generated task"),source:"heartbeat",continuationDepth:1,continuationExpiresAt:2000});await h.drained();
    assert.equal(turns,0);assert.equal(h.state("mem:room1").cancelling,undefined);
  } finally {await h.stop(1000);}
});


test("generated chains cannot extend their inherited authorization deadline", async () => {
  let now=1000,turns=0;
  const deadlines: Array<number|undefined>=[];
  const h=new Harness({runtime:new FakeRuntime(()=>{turns++;return "unfinished";}),tickMs:60000,now:()=>now,
    beforeTurn:async input=>{deadlines.push(input.continuationExpiresAt);},
    completionCheck:async()=>({state:"continue",next:"remaining",expiresAt:turns===1?2000:9000}),
    memory:{recall:async()=>"",capture:async()=>{if(turns===2)now=3000;}},
  });
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};
  try {
    await h.submit(msg("work"));await h.drained();
    assert.equal(turns,2);
    assert.deepEqual(deadlines,[undefined,2000]);
  } finally {await h.stop(1000);}
});


test("explicit continuation plans inherit the installation deadline without assessment", async () => {
  let now=1000,turns=0;
  const h=new Harness({runtime:new FakeRuntime(()=>{turns++;h.planContinuation("mem:room1",{state:"continue",next:"work"});return "unfinished";}),tickMs:60000,now:()=>now,
    continuationDeadline:()=>2000,
    completionCheck:async()=>{throw Error("explicit plan must skip assessment");},
    memory:{recall:async()=>"",capture:async()=>{now=3000;}},
  });
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};
  try {await h.submit(msg("work"));await h.drained();assert.equal(turns,1);}
  finally {await h.stop(1000);}
});


for (const premature of ["completed", "waiting", "blocked"] as const) test(`premature ${premature} assesses original task and durably executes only its missing step`, async () => {
  const { assessCompletion } = await import("./completion-default.js");
  let turns = 0, checks = 0, persisted = false;
  const original = "Implement update and run its regression test";
  const h = new Harness({runtime:new FakeRuntime(() => {
    turns++;
    if (turns === 2) assert.ok(persisted, "follow-up cannot run before its durable checkpoint");
    h.planContinuation("mem:room1",{state:turns === 1 ? premature : "completed"});
    return turns === 1 ? "Implementation done, regression test still missing" : "Regression test passed; task finished";
  }), tickMs:60000, completionCheck: (input, reply, signal) => assessCompletion({review:async prompt=>{
    checks++; assert.ok(prompt.includes(original));
    return JSON.stringify(checks === 1 ? {state:"continue",next:"Run the missing regression test",acceptance:{contractVersion:input.doneContract!.version,criterionId:"K0",observed:"Implementation done",missing:"Regression test proof"}} : {state:"completed"});
  }},input,reply,input.completionAnchor ? {task:input.completionAnchor.task} : undefined,signal)});
  h.addChannel(new MemoryChannel());
  h.onStateChange=async()=>{if(h.pendingInputs().some(i=>i.continuationDepth===1)) persisted=true;};
  try {
    await h.submit(msg(original));await h.drained();
    assert.equal(turns,2);assert.equal(checks,2);assert.ok(persisted);
    assert.equal(h.state("mem:room1").task?.state,"completed");
    await h.recoverTasks();await h.tick();await h.drained();assert.equal(turns,2);
  } finally {await h.stop(1000);}
});

test("completed assessment preserves terminal boundaries and retains inconclusive completion for recovery", async () => {
  for (const boundary of ["finished","invalid","failed","waiting","blocked","stopped","cancelled","expired","depth","pause","denied"] as const) {
    let turns=0,checks=0;
    const h=new Harness({runtime:new FakeRuntime(()=>{
      turns++;
      h.planContinuation("mem:room1",{state:boundary==="waiting" ? "waiting" : boundary==="blocked" ? "blocked" : "completed"});
      if(boundary==="stopped") void h.stopConversation("mem:room1");
      if(boundary==="cancelled") void h.cancel("mem:room1",h.state("mem:room1").current!.id!);
      if(boundary==="pause") h.paused=true;
      return "remaining original work";
    }),tickMs:60000, now:()=>3000, continuationDeadline:()=>boundary==="expired"?2000:undefined,
    completionCheck:async()=>{
      checks++;
      if(boundary==="failed") throw Error("classifier unavailable");
      if(boundary==="invalid") return {state:"continue",next:""};
      if(boundary==="finished") return {state:"completed"};
      return ["denied","waiting","blocked"].includes(boundary) ? undefined : {state:"continue",next:"remaining"};
    }});
    h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};
    try {
      await h.submit({...msg("original task"),...(boundary==="depth"?{continuationDepth:20}:{})});await h.drained();
      assert.equal(turns,boundary==="depth"?0:1,boundary);
      assert.equal(checks,["finished","invalid","failed","denied","waiting","blocked"].includes(boundary)?1:0,boundary);
      if(["finished","expired"].includes(boundary)) assert.equal(h.state("mem:room1").task?.state,"completed",boundary);
      if(["invalid","failed","denied","pause"].includes(boundary)) assert.equal(h.state("mem:room1").task?.state,"active",boundary);
    } finally {await h.stop(1000);}
  }
});

test("expired completion grant permits fresh requests but denies their autonomous follow-ups", async () => {
  let turns=0;
  const h=new Harness({runtime:new FakeRuntime(()=>{
    turns++;h.planContinuation("mem:room1",{state:"continue",next:"automatic work"});return "reply";
  }),tickMs:60000,now:()=>3000,continuationDeadline:()=>2000});
  h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};
  try {
    await h.submit(msg("fresh request"));await h.drained();
    assert.equal(turns,1);
    await h.submit(msg("another fresh request"));await h.drained();
    assert.equal(turns,2);
    assert.equal(h.state("mem:room1").cancelling,undefined);
  } finally {await h.stop(1000);}
});
