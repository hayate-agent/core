import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Harness } from "../src/harness.js";
import { parseJobs, Scheduler } from "../src/scheduler.js";
const job = { name: "fixture", schedule: "0 0 0 1 1 * 2099" };
for (const prompt of [null, false, true, 0, 42, [], ["unintended instruction"], {text: "unintended instruction"}]) {
  test(`reject malformed prompt ${JSON.stringify(prompt)} without replacing active schedule`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cron-prompt-"));
    const jobsFile = path.join(dir, "jobs.yaml");
    const scheduler = new Scheduler({} as Harness, { jobsFile, timezone: "UTC", log: () => {} });
    try {
      await writeFile(jobsFile, JSON.stringify({jobs: [job]})); await scheduler.load();
      const original = scheduler.find(job.name); const before = scheduler.list();
      await writeFile(jobsFile, JSON.stringify({jobs: [{...job, prompt}]}));
      await assert.rejects(scheduler.load(), /invalid cron prompt/i);
      assert.equal(scheduler.find(job.name), original);
      assert.deepEqual(scheduler.list(), before);
    } finally { scheduler.stop(); await rm(dir, {recursive: true, force: true}); }
  });
}
for (const extra of [{}, {prompt: ""}, {prompt: "normal task"}, {prompt: "Unicode 明\nsecond line"}, {prompt: "false"}]) {
  test(`preserve valid prompt ${JSON.stringify(extra)}`, () => {
    const jobs = [{...job, ...extra}];
    assert.deepEqual(parseJobs(JSON.stringify({jobs})), jobs);
  });
}
