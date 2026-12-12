import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ExecutionStore } from "../src/execution.js";
import { Harness, MAIN_CHAT_WORK_ROUTING } from "../src/harness.js";
import { Dispatcher } from "../src/dispatcher.js";
import { dispatcherPlugin } from "../src/builtin-plugins/dispatcher-plugin.js";
import { FakeRuntime, MemoryChannel, msg } from "./fakes.js";

async function fixture(t: import("node:test").TestContext, answer: (text: string, key: string) => string | Promise<string>,
  completionCheck?: ConstructorParameters<typeof Harness>[0]["completionCheck"]) {
  const home = await mkdtemp(path.join(os.tmpdir(), "main-chat-delegation-"));
  const store = new ExecutionStore(path.join(home, "executions.json")); await store.load();
  const runtime = new FakeRuntime(answer as (text: string, key: string) => string);
  const h = new Harness({ runtime, executionStore: store, taskLifecycle: { enabled: true, explicitChatJobs: true }, completionCheck });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  const executed: string[] = [];
  const d = new Dispatcher(store, { name: "direct", version: 1, replaySafe: true, execute: async task => { executed.push(task.input); return "worker evidence"; } },
    1, async () => {}, () => {}, key => h.dependencyCheckpoint(key), undefined, () => false, [], () => true, undefined, undefined, undefined,
    parent => h.admitDelegation(parent));
  await d.start();
  let tool: any;
  dispatcherPlugin(() => d).activate({ registerTool: (v: any) => { if (v.name === "plugin_dispatch") tool = v; }, registerCommand: () => {} } as any);
  t.after(async () => { await d.stop(); await h.stop(0); await rm(home, { recursive: true, force: true }); });
  return { store, runtime, h, d, tool: () => tool, executed };
}

test("Main delegates larger work from a plain chat turn to a Dispatcher worker", async t => {
  let receipt: any; let instructions = "";
  const f = await fixture(t, async (_text, key) => {
    receipt = JSON.parse(await f.tool().execute({ action: "submit", requestId: "audit-1", task: "Audit the repository layout" }, { sessionKey: key }));
    return "Delegated the audit to a worker.";
  }, async () => ({ state: "waiting" }));
  const key = msg("").sessionKey;
  const session = await f.h.sessionFor(key) as import("./fakes.js").FakeSession;
  await f.h.accept({ ...msg("Prüfe bitte die Repo-Struktur gründlich", "owner"), id: "chat-1", operatorSurface: true });
  await f.h.drained(); await f.d.flushEvents();
  instructions = session.options.at(-1)?.instructions ?? "";
  assert.ok(receipt?.id, "submit returned an execution receipt");
  assert.match(receipt.mandate.taskId, /^turn:/);
  const execution = f.store.list(key).find(e => e.id === receipt.id)!;
  assert.equal(execution.dependency?.original, "Prüfe bitte die Repo-Struktur gründlich");
  assert.deepEqual(f.executed, ["Audit the repository layout"]);
  assert.match(instructions, /plugin_dispatch/);
  assert.doesNotMatch(instructions, /Do not submit a worker/);
  // The carrier is not a legacy chat order and not a scheduled job turn.
  assert.equal(f.store.coreTask(execution.dependency!.taskRef!.id)?.backgroundJob, true);
});

test("plain chat turns are independently validated; unfinished work is carried on", async t => {
  const checked: string[] = [];
  let turns = 0;
  const f = await fixture(t, text => { turns++; return turns === 1 ? "Done with A. Still open: B and C." : `worked: ${text.slice(0, 40)}`; },
    async input => { checked.push(input.text); return checked.length === 1 ? { state: "continue", next: "Do B and C" } : { state: "completed" }; });
  const key = msg("").sessionKey;
  await f.h.accept({ ...msg("Erledige A, B und C", "owner"), id: "chat-2", operatorSurface: true });
  for (let i = 0; i < 5 && turns < 2; i++) { await f.h.drained(); await f.h.tick(); }
  await f.h.drained();
  assert.equal(checked[0], "Erledige A, B und C", "the validator saw the plain chat turn");
  assert.ok(turns >= 2, "the validated next step ran as an admitted continuation");
  assert.ok(f.h.snapshotSessions().find(s => s.key === key)?.tasks?.some(task => task.id.startsWith("turn:")));
});

test("repeated validator gaps without progress stop instead of burning tokens", async t => {
  let turns = 0;
  const f = await fixture(t, () => { turns++; return "I read the same file again. Still open: B."; },
    async input => ({ state: "continue", next: "Do B", ...(input.doneContract ? { acceptance: { contractVersion: input.doneContract.version,
      criterionId: "K0", observed: "The same file was read again.", missing: "B is not done." } } : {}) }));
  await f.h.accept({ ...msg("Erledige B", "owner"), id: "chat-loop", operatorSurface: true });
  for (let i = 0; i < 40; i++) { await f.h.drained(); await f.h.tick(); }
  await f.h.drained();
  assert.ok(turns >= 2, "at least one admitted continuation ran");
  assert.ok(turns <= 4, `the unchanged DoD gap must stop quickly (ran ${turns} turns)`);
});

test("a completed plain chat turn creates no carrier and no follow-up", async t => {
  let turns = 0;
  const f = await fixture(t, () => { turns++; return "Answer"; }, async () => ({ state: "completed" }));
  const key = msg("").sessionKey;
  await f.h.accept({ ...msg("Wie spät ist es?", "owner"), id: "chat-3", operatorSurface: true });
  await f.h.drained(); await f.h.tick(); await f.h.drained();
  assert.equal(turns, 1);
  assert.equal(f.store.tasks().length, 0);
  assert.deepEqual(f.h.snapshotSessions().find(s => s.key === key)?.tasks ?? [], []);
});

test("routing guidance separates immediate delegation from deferred jobs, crons and work items", () => {
  assert.match(MAIN_CHAT_WORK_ROUTING, /plugin_dispatch/);
  assert.match(MAIN_CHAT_WORK_ROUTING, /plugin_background_job only for delayed\/deferred/);
  assert.match(MAIN_CHAT_WORK_ROUTING, /crons/);
  assert.match(MAIN_CHAT_WORK_ROUTING, /work items/);
});
