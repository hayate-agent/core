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
