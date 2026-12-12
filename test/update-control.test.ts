import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listenUpdateControl, closeUpdateControl, updateCommandLine, updateControlPath } from "../src/update-control.js";
import { runForeground } from "../src/launcher.js";
import { softwareUpdatePolicy, type SoftwareUpdateAction } from "../src/software-updates.js";

// Unix socket paths are limited to ~104 bytes on macOS; keep the fixture home short.
const shortHome = () => mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "uc-"));

test("update CLI reaches the running owner over a private socket and reports its status", async () => {
  const home = await shortHome();
  try {
    await mkdir(path.join(home, "software-updates"), { mode: 0o700 });
    const seen: SoftwareUpdateAction[] = [];
    const server = await listenUpdateControl(home, async action => {
      seen.push(action);
      if (action === "install") throw Error("No prepared update; run /update check first");
      return { phase: action === "check" ? "checking" : "idle", detail: `did ${action}`, updatedAt: 0,
        selection: { schema: 1, release: "r", plan: { id: "p", revisions: { core: "a".repeat(40), plugins: "b".repeat(40), webui: "c".repeat(40) }, sources: {} as never } } };
    });
    try {
      assert.equal((await stat(updateControlPath(home))).mode & 0o777, 0o600, "socket is owner-only");
      const status = await updateCommandLine(["status"], home);
      assert.equal(status.code, 0);
      assert.match(status.output, /Phase: idle\nDetail: did status\nActive: core aaaaaaaaaaaa, plugins bbbbbbbbbbbb, webui cccccccccccc/);
      const check = await updateCommandLine(["check", "--json"], home);
      assert.equal(JSON.parse(check.output).status.phase, "checking");
      const install = await updateCommandLine(["install"], home);
      assert.equal(install.code, 1);
      assert.match(install.output, /No prepared update/);
      assert.deepEqual(seen, ["status", "check", "install"]);
      assert.equal((await updateCommandLine(["restart"], home)).code, 2, "only status|check|install");
      assert.equal((await updateCommandLine([], home)).code, 2);
    } finally { await closeUpdateControl(server, home); }
    assert.equal(existsSync(updateControlPath(home)), false, "socket removed on close");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("without a running agent status falls back to the retained journal and check is refused", async () => {
  const home = await shortHome();
  try {
    assert.match((await updateCommandLine(["status"], home)).output, /not running .* no update state/);
    await mkdir(path.join(home, "software-updates"), { mode: 0o700 });
    await writeFile(path.join(home, "software-updates", "status.json"), JSON.stringify({ phase: "prepared", detail: "awaiting restart", updatedAt: 0 }));
    const status = await updateCommandLine(["status"], home);
    assert.equal(status.code, 0);
    assert.match(status.output, /Phase: prepared \(agent not running; last retained state\)/);
    const check = await updateCommandLine(["check"], home);
    assert.equal(check.code, 1);
    assert.match(check.output, /not running/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("the foreground update owner serves the control socket for its lifetime only", async () => {
  const home = await shortHome();
  try {
    const flag = path.join(home, "probe");
    // The child asks the CLI path while it runs; the owner is the real launcher with updates disabled.
    const entry = path.join(home, "runtime.cjs");
    await writeFile(entry, `const fs=require('fs');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(flag)})){clearInterval(t);process.exit(0);}},20);`);
    await writeFile(path.join(home, "hayate-agent.yaml"), "softwareUpdates:\n  enabled: false\n");
    const running = runForeground(entry, ["run", "--home", home], [], { updates: { home, policy: softwareUpdatePolicy({ enabled: false }), external: false } });
    let status: Awaited<ReturnType<typeof updateCommandLine>> | undefined;
    for (let i = 0; i < 200 && !status?.output.includes("disabled"); i++) {
      status = await updateCommandLine(["status"], home); await new Promise(r => setTimeout(r, 20));
    }
    assert.match(status!.output, /Phase: disabled/);
    assert.doesNotMatch(status!.output, /not running/, "answered live by the owner");
    await writeFile(flag, "");
    assert.equal(await running, 0);
    assert.equal(existsSync(updateControlPath(home)), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("closing the owner does not wait for an idle or trickling control client", async () => {
  const home = await shortHome();
  try {
    await mkdir(path.join(home, "software-updates"), { mode: 0o700 });
    const server = await listenUpdateControl(home, async () => ({ phase: "idle", detail: "", updatedAt: 0 }));
    const client = createConnection(updateControlPath(home));
    await new Promise<void>(resolve => client.once("connect", () => resolve()));
    client.on("error", () => {}); client.write("{");
    const started = Date.now();
    await closeUpdateControl(server, home);
    assert.ok(Date.now() - started < 1000, "close is immediate");
    client.destroy();
  } finally { await rm(home, { recursive: true, force: true }); }
});
