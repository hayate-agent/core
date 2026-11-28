import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Harness } from "../src/harness.js";
import { parseJobs, Scheduler } from "../src/scheduler.js";
const job = { name: "fixture", schedule: "0 0 0 1 1 * 2099" };
for (const jobs of [null, false, true, 0, 1, "", "disabled", {}, { fixture: job }]) {
  test(`reject malformed jobs ${JSON.stringify(jobs)} without losing active schedule`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cron-jobs-"));
    const jobsFile = path.join(dir, "jobs.yaml");
    const scheduler = new Scheduler({} as Harness, { jobsFile, timezone: "UTC", log: () => {} });
    try {
      await writeFile(jobsFile, JSON.stringify({ jobs: [job] })); await scheduler.load();
      const original = scheduler.find("fixture"); const before = scheduler.list();
      await writeFile(jobsFile, JSON.stringify({ jobs }));
      await assert.rejects(scheduler.load(), /jobs.*array/i);
      assert.equal(scheduler.find("fixture"), original);
      assert.deepEqual(scheduler.list(), before);
    } finally { scheduler.stop(); await rm(dir, { recursive: true, force: true }); }
  });
}
for (const text of ["", "null", "{}", "jobs: []", "# no jobs\n"]) {
  test(`preserve empty configuration ${JSON.stringify(text)}`, () => assert.deepEqual(parseJobs(text), []));
}
test("preserve valid nonempty jobs collection", () => assert.deepEqual(parseJobs(JSON.stringify({ jobs: [job] })), [job]));
