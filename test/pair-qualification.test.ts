import assert from "node:assert/strict";
import { test } from "node:test";
import { pairQualificationPolicy, verifyPairQualification } from "../src/pair-qualification.js";

const policy = { api: "https://forge.example/api/v1/repos/harness/webui", publisher: "harness-promotion" };
const subject = { revisions: { plugins: "b".repeat(40), webui: "a".repeat(40) }, sources: { plugins: { repository: "https://forge.example/harness/plugins.git" }, webui: { repository: "https://forge.example/harness/webui.git" } } };
const good = { context: "hayate-pair-v1/plugins-" + subject.revisions.plugins, status: "success", creator: { login: policy.publisher }, target_url: "https://forge.example/harness/overlays/actions/runs/123" };
const reply = (value: unknown) => (async () => Response.json(value)) as typeof fetch;

test("exact pair proof is bound to source repos, both SHAs and installed-owner publisher", async () => {
  let requested = "";
  await verifyPairQualification(policy, subject, undefined, (async (url, opts) => { requested = String(url); assert.equal(opts?.redirect, "error"); return Response.json([good]); }) as typeof fetch);
  assert.ok(requested.includes(subject.revisions.webui));
  const bad = [[], [{ ...good, status: "pending" }], [{ ...good, status: "failure" }], [{ ...good, creator: { login: "candidate-author" } }], [{ ...good, context: "hayate-pair-v1/plugins-" + "c".repeat(40) }], [{ ...good, target_url: "https://foreign/runs/123" }], [{ ...good, target_url: good.target_url + "/suffix" }], [{ ...good, status: "pending" }, good]];
  for (const proof of bad) await assert.rejects(verifyPairQualification(policy, subject, undefined, reply(proof)));
  await assert.rejects(verifyPairQualification(undefined, subject, undefined, reply([good])), /owner-configured/);
  await assert.rejects(verifyPairQualification(policy, { ...subject, variant: {} }, undefined, reply([good])), /scope mismatch/);
  await assert.rejects(verifyPairQualification(policy, { ...subject, sources: { ...subject.sources, plugins: { repository: "https://foreign/harness/plugins.git" } } }, undefined, reply([good])), /scope mismatch/);
});

test("authority cannot be injected from a credential URL or arbitrary path; network/body failures deny", async () => {
  assert.deepEqual(pairQualificationPolicy(policy), policy);
  for (const api of ["http://forge.example/api/v1/repos/harness/webui", "https://token@forge.example/api/v1/repos/harness/webui", policy.api + "?secret=x", "https://forge.example/other"]) assert.throws(() => pairQualificationPolicy({ ...policy, api }));
  await assert.rejects(verifyPairQualification(policy, subject, undefined, (async () => new Response("error", { status: 503 })) as typeof fetch));
  await assert.rejects(verifyPairQualification(policy, subject, undefined, (async () => new Response("x".repeat(270000))) as typeof fetch), /too large/);
  await assert.rejects(verifyPairQualification(policy, subject, undefined, (async () => { throw Error("network down"); }) as typeof fetch));
});

test("authority is a top-level key that reaches the update policy", async () => {
  const { defaultConfig } = await import("../src/config.js");
  const authority = { api: "https://forge.example/api/v1/repos/harness/webui", publisher: "harness-promotion" };
  assert.deepEqual(defaultConfig({ pairQualification: authority }).softwareUpdates?.pairQualification, authority);
  assert.equal(defaultConfig().softwareUpdates?.pairQualification, undefined);
  assert.throws(() => defaultConfig({ pairQualification: { api: "http://forge.example/x", publisher: "p" } }), /pair/i);
});

test("delegated launcher loads its own configuration, so an older launcher's policy cannot drop the enrolled authority", async t => {
  const { startupPolicy } = await import("../src/launcher.js");
  const { softwareUpdatePolicy } = await import("../src/software-updates.js");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os"), path = await import("node:path");
  const home = await mkdtemp(path.join(os.tmpdir(), "pair-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const authority = { api: "https://forge.example/api/v1/repos/harness/webui", publisher: "harness-promotion" };
  await writeFile(path.join(home, "hayate-agent.yaml"), `pairQualification:\n  api: ${authority.api}\n  publisher: ${authority.publisher}\n`);
  const stale = softwareUpdatePolicy({}); // what a launcher from before this change passes along
  assert.equal(stale.pairQualification, undefined);
  assert.deepEqual((await startupPolicy({ updates: { home, policy: stale }, delegateOwner: true })).pairQualification, authority);
  // Non-delegating callers keep the explicit options (embedded use, tests).
  assert.equal((await startupPolicy({ updates: { home, policy: stale } })).pairQualification, undefined);
  // Enrollment after the enforcing launcher was selected is picked up at the next start without editing the old launcher.
  await writeFile(path.join(home, "hayate-agent.yaml"), "agent: x\n");
  assert.equal((await startupPolicy({ updates: { home, policy: stale }, delegateOwner: true })).pairQualification, undefined);
});

test("the running child's own loaded settings are the authority; a startup race or silent child stays fail-closed", async () => {
  const { RunningWebui } = await import("../src/launcher.js");
  const { combineWebuiActivation } = await import("../src/software-updates.js");
  assert.equal(combineWebuiActivation("inactive", "inactive"), "inactive");
  assert.equal(combineWebuiActivation("unknown", "inactive"), "unknown");
  assert.equal(combineWebuiActivation("inactive", "unknown"), "unknown");
  assert.equal(combineWebuiActivation("unknown", "active"), "active");
  assert.equal(combineWebuiActivation("active", "inactive"), "active");
  // Startup race: disk says inactive before and after, the child nevertheless loaded WebUI as active in between.
  let disk: "active" | "inactive" | "unknown" = "inactive";
  const raced = new RunningWebui(async () => disk);
  raced.begin();
  assert.equal(await raced.current(), "unknown", "child started but has not reported: never inferred from a pre-start sample");
  raced.report(true);
  assert.equal(await raced.current(), "active", "child's own state wins over a disk that says inactive");
  assert.equal(await raced.current(), "active", "still held for the activation decision after exit");
  raced.release();
  assert.equal(await raced.current(), "inactive", "released only after the exit was fully processed");
  // A child that reports inactive, then the disk changes: disk can only add requirements, never remove them.
  const quiet = new RunningWebui(async () => disk);
  quiet.begin(); quiet.report(false);
  assert.equal(await quiet.current(), "inactive");
  disk = "active"; assert.equal(await quiet.current(), "active");
  disk = "unknown"; assert.equal(await quiet.current(), "unknown");
  // Malformed reports from a child are ignored (still unknown).
  const odd = new RunningWebui(async () => "inactive");
  odd.begin(); odd.report("false"); odd.report(undefined);
  assert.equal(await odd.current(), "unknown");
  // No child at all: the on-disk state decides.
  assert.equal(await new RunningWebui(async () => "inactive").current(), "inactive");
});

test("enable after start followed by a pending disable keeps qualification required until the child reports deactivation", async () => {
  const { RunningWebui } = await import("../src/launcher.js");
  let disk: "active" | "inactive" | "unknown" = "inactive";
  const webui = new RunningWebui(async () => disk);
  webui.begin(); webui.report(false);                       // child ready: WebUI not loaded
  assert.equal(await webui.current(), "inactive");
  disk = "active"; webui.report(true);                      // enabled live (hayate-webui-state from the child)
  disk = "inactive";                                        // disabled on disk; live deactivation still pending
  assert.equal(await webui.current(), "active", "owner refresh and update checks still require qualification");
  webui.report(false);                                      // child completed the deactivation
  assert.equal(await webui.current(), "inactive");
});

test("a replacement owner keeps update checks and the retained prepared notice alive after a live state change", async () => {
  const { adoptReplacementOwner } = await import("../src/launcher.js");
  const calls: string[] = [];
  const owner = { start: () => calls.push("start"), stop: () => calls.push("stop") };
  adoptReplacementOwner(owner, { stopping: false, runtimeReady: true }, () => calls.push("flush"));
  assert.deepEqual(calls, ["start", "flush"], "runtime already ready: the replacement starts at once");
  calls.length = 0;
  adoptReplacementOwner(owner, { stopping: false, runtimeReady: false }, () => calls.push("flush"));
  assert.deepEqual(calls, [], "runtime not ready yet: hayate-runtime-ready will start it");
  adoptReplacementOwner(owner, { stopping: true, runtimeReady: true }, () => calls.push("flush"));
  assert.deepEqual(calls, ["stop"], "shutting down: the replacement is stopped, never started");
});
