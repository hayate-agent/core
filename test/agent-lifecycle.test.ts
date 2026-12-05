import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import { AgentLifecycle } from "../src/agent-lifecycle.js";

test("lifecycle distinguishes loaded builds from updater candidates without leaking journal details", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-lifecycle-"));
  try {
    const first = new AgentLifecycle(home, { version: "1", revision: "aaa" }, 1000);
    await first.open(); first.state("running");
    const second = new AgentLifecycle(home, { version: "1", revision: "bbb" }, 2000);
    await second.open();
    assert.deepEqual(second.snapshot().previous, { version: "1", revision: "aaa", startedAt: 1000 });
    await mkdir(path.join(home, "software-updates"));
    await writeFile(path.join(home, "software-updates/status.json"), JSON.stringify({ phase: "preparing", updatedAt: 3000, detail: "private/path", selection: { token: "never exported" } }));
    await second.refreshUpdate();
    assert.deepEqual(second.snapshot().update, { phase: "preparing", updatedAt: 3000 });
    assert.equal(second.snapshot().core.revision, "bbb");
    assert.doesNotMatch(JSON.stringify(second.snapshot()), /private|token/);
    second.state("restarting"); assert.equal(second.snapshot().state, "restarting");
    const copy = second.snapshot(); copy.core.version = "not host"; assert.equal(second.snapshot().core.version, "1");
    await writeFile(path.join(home, "software-updates/status.json"), 'broken');
    await second.refreshUpdate(); assert.equal(second.snapshot().update, undefined);
    await writeFile(path.join(home, "agent-runtime.json"), 'broken');
    const warnings: string[] = [];
    const recovered = new AgentLifecycle(home, { version: "2" }, 4000, text => warnings.push(text));
    await recovered.open(); assert.equal(recovered.snapshot().previous, undefined); assert.equal(warnings.length, 1);
  } finally { await rm(home, { recursive: true, force: true }); }
});
