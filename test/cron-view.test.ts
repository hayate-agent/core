import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Scheduler } from "../src/scheduler.js";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";

const own = { platform: "workspace", chat_id: "chat1", user_id: "op" };
const jobs = [
  { name: "mine", schedule: "0 0 0 1 1 * 2099", prompt: "Check the backup\n  again", origin: own },
  { name: "thread", schedule: "0 0 0 1 1 * 2099", prompt: "t", origin: { ...own, thread_id: "x" } },
  { name: "other", schedule: "0 0 0 1 1 * 2099", prompt: "secret of another chat", origin: { ...own, chat_id: "chat2" } },
  { name: "wide", schedule: "0 0 0 1 1 * 2099", script: "check.sh" },
  { name: "paused", schedule: "0 0 0 1 1 * 2099", prompt: "p", origin: own, enabled: false },
];

test("a conversation sees its own scheduled jobs and the agent-wide ones, never another conversation's", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cron-view-")), file = path.join(home, "jobs.yaml");
  const scheduler = new Scheduler({ paused: false } as never, { jobsFile: file, timezone: "UTC", log: () => {} });
  try {
    await writeFile(file, JSON.stringify({ jobs })); await scheduler.load();
    const view = scheduler.view("workspace:chat1");
    assert.deepEqual(view.map(job => [job.name, job.scope, job.enabled]), [["mine", "chat", true], ["wide", "agent", true], ["paused", "chat", false]]);
    assert.equal(view[0].prompt, "Check the backup again", "whitespace folded");
    assert.deepEqual(view.map(job => job.running), [false, false, false], "nothing is running now");
    (scheduler as unknown as { active: Map<string, Set<object>> }).active.set("mine", new Set([{ abort: new AbortController(), done: Promise.resolve() }]));
    assert.deepEqual(scheduler.view("workspace:chat1").map(job => job.running), [true, false, false], "a job that is executing right now says so");
    assert.match(view[0].next ?? "", /^2099-01-01T/, "next run as ISO time");
    assert.equal(view[2].next, undefined, "a paused job has no next run to promise");
    assert.deepEqual(scheduler.view("workspace:chat1:x").map(job => job.name), ["thread", "wide"], "a thread is its own conversation");
    assert.deepEqual(scheduler.view("workspace:chat2").map(job => job.name), ["other", "wide"]);
    assert.deepEqual(scheduler.view("workspace:nobody").map(job => job.name), ["wide"], "an unknown conversation sees only agent-wide jobs");
    assert.equal(JSON.stringify(scheduler.view("workspace:chat1")).includes("secret of another chat"), false);
    assert.equal("origin" in view[0] || "deliver" in view[0], false, "no creator or delivery data");
  } finally { scheduler.stop(); await rm(home, { recursive: true, force: true }); }
});

test("settled occurrence history survives restoring the host sessions and stays in its own chat", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cron-history-")), file = path.join(home, "jobs.yaml");
  const runtime = new FakeRuntime(() => "Done");
  const harness = new Harness({ runtime, completionCheck: async () => ({ state: "completed" }) });
  harness.onStateChange = async () => {};
  const scheduler = new Scheduler(harness, { jobsFile: file, timezone: "UTC" });
  const restored = new Harness({ runtime: new FakeRuntime(() => { throw Error("No replay expected"); }) });
  const next = new Scheduler(restored, { jobsFile: file, timezone: "UTC" });
  try {
    const configured = { ...jobs[0], deliver: "local" };
    await writeFile(file, JSON.stringify({ jobs: [configured] }));
    await scheduler.load();
    const job = scheduler.find("mine")!;
    await scheduler.runJob(job, true); await harness.waitForSessionIdle("cron:mine");
    await scheduler.runJob(job, true); await harness.waitForSessionIdle("cron:mine");
    const original = scheduler.view("workspace:chat1")[0].occurrences!;
    assert.deepEqual(original.map(run => run.state), ["completed", "completed"], JSON.stringify(harness.state("cron:mine").tasks?.map(task => [task.id, task.state, task.cronScope, task.anchor?.receivedAt])));
    assert.equal(new Set(original.map(run => run.id)).size, 2);
    restored.restoreSessions(JSON.parse(JSON.stringify(harness.snapshotSessions())));
    await next.load();
    assert.deepEqual(next.view("workspace:chat1")[0].occurrences, original);
    assert.deepEqual(next.view("workspace:chat2"), []);
    await writeFile(file, JSON.stringify({ jobs: [{ ...configured, prompt: "Different configuration" }] }));
    await next.load();
    assert.equal(next.view("workspace:chat1")[0].occurrences, undefined);
  } finally { scheduler.stop(); next.stop(); await harness.stop(0); await restored.stop(0); await rm(home, { recursive: true, force: true }); }
});

test("the view is bounded and cut", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cron-view-")), file = path.join(home, "jobs.yaml");
  const scheduler = new Scheduler({ paused: false } as never, { jobsFile: file, timezone: "UTC", log: () => {} });
  try {
    await writeFile(file, JSON.stringify({ jobs: Array.from({ length: 80 }, (_, i) => ({ name: "j" + i, schedule: "0 0 0 1 1 * 2099", prompt: "x".repeat(900) })) })); await scheduler.load();
    const view = scheduler.view("k"); assert.equal(view.length, 50); assert.equal(view[0].prompt!.length, 300);
  } finally { scheduler.stop(); await rm(home, { recursive: true, force: true }); }
});
