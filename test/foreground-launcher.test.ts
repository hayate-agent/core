import assert from "node:assert/strict";
import { test } from "node:test";
import { heavy } from "./heavy.js";
import { mkdtemp, writeFile, readFile, rm, mkdir, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exitWatchdog, runForeground, runtimeEntrypoint } from "../src/launcher.js";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

test("watchdog requires a shutdown fence, honors one budget and disarms on close", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals: unknown[] = [];
  const runtime = { pid: 123, signalCode: null, exitCode: null, kill: (name: unknown) => !!signals.push(name) };
  const guard = exitWatchdog(runtime);
  const saved = { type: "hayate-restart-saved", restart: true };
  guard.observe({ type: "hayate-runtime-ready", timeoutSeconds: 1 });
  guard.observe({ type: "hayate-restart" }); // session selection only
  guard.observe({ type: "hayate-shutdown", restart: true, timeoutSeconds: 0 });
  guard.observe(saved);
  t.mock.timers.tick(3_700_000);
  const fence = { type: "hayate-shutdown", restart: true, timeoutSeconds: 3 };
  guard.observe(fence);
  t.mock.timers.tick(4999);
  guard.observe({ ...fence, timeoutSeconds: 3600 });
  guard.arm();
  assert.deepEqual(signals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(signals, ["SIGKILL"]);
  guard.observe(saved); // too late, and the earlier unsolicited receipt was invalid
  assert.equal(guard.close(null, "SIGKILL"), null);
  const next = exitWatchdog(runtime);
  next.observe(fence);
  next.observe(saved);
  assert.equal(next.close(null, "SIGKILL"), null, "external kill must not activate updates");
  t.mock.timers.tick(3_700_000);
  assert.deepEqual(signals, ["SIGKILL"]);
});

test("supervisor termination and failed kill never become restart authority", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const stop of [true, false]) {
    let killed = false;
    const guard = exitWatchdog({ pid: 123, exitCode: null, signalCode: null, kill: () => { killed = true; return stop; } });
    guard.observe({ type: "hayate-runtime-ready", timeoutSeconds: 2 });
    if (stop) guard.arm();
    guard.observe({ type: "hayate-shutdown", restart: true, timeoutSeconds: 2 });
    guard.observe({ type: "hayate-restart-saved", restart: true });
    t.mock.timers.tick(3999);
    assert.equal(killed, false);
    t.mock.timers.tick(1);
    assert.equal(killed, true);
    assert.equal(guard.close(null, "SIGKILL"), null);
  }
});

test("foreground restart waits for the old owner, retains arguments and the requested session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "foreground-restart-"));
  try {
    const entry = path.join(root, "runtime.cjs");
    await writeFile(entry, `const fs=require('fs'),p=${JSON.stringify(path.join(root, "calls"))};
const rows=fs.existsSync(p)?JSON.parse(fs.readFileSync(p)):[];
rows.push({pid:process.pid,args:process.argv.slice(2),session:process.env.HAYATE_RESTART_SESSION});fs.writeFileSync(p,JSON.stringify(rows));
if(rows.length===1){process.send({type:'hayate-restart',session:'12345678-1234-1234-1234-123456789abc'});process.exitCode=75;}
else{try{process.kill(rows[0].pid,0);process.exitCode=9;}catch{process.exitCode=0;}}`);
    assert.equal(await runForeground(entry, ["run", "--home", "a path"], []), 0);
    const rows = JSON.parse(await readFile(path.join(root, "calls"), "utf8"));
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].pid, rows[1].pid);
    assert.deepEqual(rows.map((r: any) => r.args), [["run", "--home", "a path"], ["run", "--home", "a path"]]);
    assert.equal(rows[1].session, "12345678-1234-1234-1234-123456789abc");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("foreground restart follows an updated current release selector instead of pinning old imports", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "foreground-release-"));
  try {
    await mkdir(path.join(root, "old")); await mkdir(path.join(root, "new"));
    await writeFile(path.join(root, "old/launcher.js"), ""); await writeFile(path.join(root, "new/launcher.js"), "");
    await symlink("old", path.join(root, "current"));
    await symlink(path.join(root, "current/launcher.js"), path.join(root, "installed-command"));
    const log = path.join(root, "calls");
    await writeFile(path.join(root, "old/cli.js"), `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},'old\\n');fs.unlinkSync(${JSON.stringify(path.join(root, "current"))});fs.symlinkSync('new',${JSON.stringify(path.join(root, "current"))});process.exit(75);`);
    await writeFile(path.join(root, "new/cli.js"), `require('fs').appendFileSync(${JSON.stringify(log)},'new\\n');`);
    const entry = runtimeEntrypoint(path.join(root, "installed-command"));
    assert.equal(entry, path.join(root, "current/cli.js"));
    assert.equal(await runForeground(entry, [], []), 0);
    assert.equal(await readFile(log, "utf8"), "old\nnew\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("foreground termination waits for graceful child cleanup and does not restart exit 75", heavy(), async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "foreground-signal-"));
  try {
    const entry = path.join(root, "runtime.cjs"), ready = path.join(root, "ready"), done = path.join(root, "done");
    await writeFile(entry, `const fs=require('fs');fs.appendFileSync(${JSON.stringify(ready)},'started\\n');
process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(${JSON.stringify(done)},'cleaned');process.exit(75)},100));setInterval(()=>{},1000);`);
    const module = pathToFileURL(path.resolve("src/launcher.ts")).href;
    const code = `const {runForeground}=await import(${JSON.stringify(module)});process.exitCode=await runForeground(${JSON.stringify(entry)},[],[]);`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { stdio: "ignore" });
    const exited = new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
    let found = false;
    for (let i = 0; i < 200; i++) { try { found = (await readFile(ready, "utf8")) === "started\n"; if (found) break; } catch {} await new Promise(r => setTimeout(r, 10)); }
    assert.ok(found);
    child.kill("SIGTERM");
    assert.equal(await exited, 143);
    assert.equal(await readFile(done, "utf8"), "cleaned");
    assert.equal(await readFile(ready, "utf8"), "started\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const code of [0, 1, 3]) test(`foreground exit ${code} is not a restart request`, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "foreground-exit-"));
  try {
    const entry = path.join(root, "runtime.cjs");
    await writeFile(entry, `require('fs').appendFileSync(${JSON.stringify(path.join(root, "calls"))},'called\\n');process.exit(${code});`);
    assert.equal(await runForeground(entry, [], []), code);
    assert.equal(await readFile(path.join(root, "calls"), "utf8"), "called\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
