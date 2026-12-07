import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ExecutionContexts } from "../src/execution-contexts.js";
import { Harness } from "../src/harness.js";
import { PiRuntime } from "../src/runtime/pi.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";
import type { OpenSessionOptions } from "../src/types.js";

test("explicit rebind changes a stream folder while implicit binds stay immutable", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "hy-rebind-")));
  try {
    const a = path.join(home, "a"), b = path.join(home, "b"); await mkdir(a); await mkdir(b);
    const file = path.join(home, "contexts.json");
    const contexts = new ExecutionContexts(file, home); await contexts.load();
    await contexts.bind("stream", { cwd: a });
    await assert.rejects(contexts.bind("stream", { cwd: b }), /immutable/);
    assert.deepEqual(await contexts.rebind("stream", { cwd: b }), { cwd: b, directories: [b] });
    assert.equal(contexts.get("stream").cwd, b);
    const restored = new ExecutionContexts(file, home); await restored.load();
    assert.equal(restored.get("stream").cwd, b, "the change is durable");
    await assert.rejects(contexts.rebind("stream", { cwd: path.join(home, "missing") }));
    assert.equal(contexts.get("stream").cwd, b, "a refused change keeps the previous folder");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("folder change is refused while work runs and resumes the carried conversation afterwards", async () => {
  const runtime = new FakeRuntime();
  const opened: OpenSessionOptions[] = [];
  const original = runtime.open.bind(runtime);
  runtime.open = async (key, options = {}) => { opened.push(options); return original(key, options); };
  const relocations: Array<[string, string, string | undefined]> = [];
  (runtime as any).relocateSession = async (key: string, from: string, id?: string) => { relocations.push([key, from, id]); return "carried"; };
  const harness = new Harness({ runtime, tickMs: 60_000, busyMode: "queue", log: () => {} });
  const ch = new MemoryChannel(); harness.addChannel(ch);
  try {
    await harness.submit(msg("hello")); await harness.drained();
    const live = runtime.sessions.get("mem:room1")!;
    const release = live.hold();
    const running = harness.submit(msg("busy"));
    await new Promise<void>(r => setImmediate(r));
    let rebinds = 0;
    await assert.rejects(harness.changeExecutionDirectory("mem:room1", "/old", async () => { rebinds++; return { cwd: "/new", directories: ["/new"] }; }), /active or queued/);
    assert.equal(rebinds, 0, "nothing is rebound while a turn runs");
    release(); await running; await harness.drained();

    const sessionId = live.status().sessionId;
    const result = await harness.changeExecutionDirectory("mem:room1", "/old", async () => { rebinds++; return { cwd: "/new", directories: ["/new"] }; });
    assert.deepEqual(result, { cwd: "/new", directories: ["/new"] });
    assert.equal(rebinds, 1);
    assert.deepEqual(relocations, [["mem:room1", "/old", sessionId]]);
    assert.equal(harness.state("mem:room1").session, undefined, "the old-folder session is closed");

    await harness.submit(msg("after")); await harness.drained();
    assert.equal(opened.at(-1)?.sessionId, "carried", "the next turn resumes the carried conversation");
    assert.equal(ch.texts().at(-1), "echo: after");
  } finally { await harness.stop(1000); }
});

test("real PI relocation carries the stored conversation into the new folder", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "hy-relocate-")));
  try {
    const a = path.join(home, "a"), b = path.join(home, "b"); await mkdir(a); await mkdir(b);
    const contexts = new ExecutionContexts(path.join(home, "contexts.json"), home); await contexts.load();
    await contexts.bind("stream", { cwd: a });
    const runtime = new PiRuntime({ cwd: home, sessionsDir: path.join(home, "sessions"), skillPaths: [], tools: [],
      executionContext: key => contexts.get(key), approvals: { mode: "off", tools: [] } } as any);
    const dir = path.join(home, "sessions", "stream");
    await mkdir(dir, { recursive: true });
    const original = SessionManager.create(a, dir);
    original.appendMessage({ role: "user", content: [{ type: "text", text: "remember me" }], timestamp: Date.now() } as any);
    original.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], api: "x", provider: "x", model: "x",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() } as any);
    const id = original.getSessionId();
    assert.equal((await SessionManager.list(b, dir)).length, 0, "native discovery is folder-scoped");

    await contexts.rebind("stream", { cwd: b });
    const carried = await runtime.relocateSession("stream", a, id);
    assert.ok(carried && carried !== id);
    const rows = await SessionManager.list(b, dir);
    assert.deepEqual(rows.map(row => row.id), [carried]);
    const entries = SessionManager.open(rows[0]!.path, dir, b).getEntries();
    assert.ok(JSON.stringify(entries).includes("remember me"), "history continues in the new folder");
    assert.equal((await SessionManager.list(a, dir)).length, 1, "the original transcript stays untouched");
    assert.equal(await runtime.relocateSession("stream", b, carried), carried, "same folder is a no-op");
  } finally { await rm(home, { recursive: true, force: true }); }
});
