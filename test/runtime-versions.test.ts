import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { activeOverlay, createRuntimeVersions, type ActiveVersion } from "../src/runtime-versions.js";

const revision = (char: string) => char.repeat(40);
const part = (component: ActiveVersion["component"], char: string, from?: string): ActiveVersion => ({ component, revision: revision(char), ...(from ? { fromRevision: revision(from), notes: ["Fixed activation"] } : {}) });

test("only successful observations survive a restart, group changes and identify a proven reversal", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "runtime-versions-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const a = part("core", "a"), b = part("core", "b", "a"), c = part("plugins-overlay", "c"), d = part("plugins-overlay", "d", "c"), bundled = part("plugins-bundled", "e");
  let journal = createRuntimeVersions(home, () => 10);
  await journal.record([a, c, bundled]);
  const baseline = journal.read()!;
  assert.equal(baseline.sequence, 0);
  journal = createRuntimeVersions(home, () => 20);
  assert.equal(journal.read(), undefined, "startup has not proven that the loaded version works");
  await journal.record([a, c, bundled]);
  assert.deepEqual(journal.read(), baseline);
  await journal.record([b, d, bundled]);
  let state = journal.read()!;
  assert.equal(state.installation, baseline.installation);
  assert.equal(state.sequence, 1);
  assert.equal(state.events[0]?.at, 20);
  assert.deepEqual(state.events[0]?.changes.map(v => v.after.component), ["core", "plugins-overlay"]);
  assert.equal(state.events[0]?.changes[0]?.before?.revision, a.revision);
  await journal.record([a, d, bundled]);
  state = journal.read()!;
  assert.equal(state.events[1]?.changes[0]?.rollback, true);
  assert.equal(state.events[1]?.changes.length, 1);
});

test("overlay evidence comes from the loaded path and only accepts matching notes", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "runtime-overlay-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, "overlay-v1.2.3");
  const entry = path.join(root, "workspace", "index.mjs");
  await mkdir(path.dirname(entry), { recursive: true });
  await mkdir(path.join(root, "shared"));
  await writeFile(entry, "export {}\n");
  const alias = path.join(home, "current");
  await symlink(root, alias, "dir");
  assert.equal(await activeOverlay(path.join(alias, "workspace/index.mjs")), undefined);
  await writeFile(path.join(root, "shared/plugin-source-revision.txt"), revision("a"));
  await writeFile(path.join(root, "shared/plugin-release-notes.json"), JSON.stringify({ schema: 1, component: "plugins", revision: revision("b"), notes: ["Wrong release"] }));
  assert.deepEqual(await activeOverlay(entry), part("plugins-overlay", "a"));
  await writeFile(path.join(root, "shared/plugin-release-notes.json"), JSON.stringify({ schema: 1, component: "plugins", revision: revision("a"), fromRevision: revision("b"), notes: ["Fixed activation"] }));
  assert.deepEqual(await activeOverlay(entry), part("plugins-overlay", "a", "b"));
  const variant = "f".repeat(64);
  await writeFile(path.join(root, "shared/plugin-runtime-build.json"), JSON.stringify({ schema: 1, revision: revision("a"), variant }));
  assert.deepEqual(await activeOverlay(entry), { ...part("plugins-overlay", "a"), variant }, "public notes do not describe patched bytes");
  await writeFile(path.join(root, "shared/plugin-release-notes.json"), JSON.stringify({ schema: 1, component: "plugins", revision: revision("a"), variant, notes: ["x".repeat(221)] }));
  assert.deepEqual(await activeOverlay(entry), { ...part("plugins-overlay", "a"), variant }, "oversized notes do not hide the activated identity");
});
