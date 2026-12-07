import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Harness } from "../src/harness.js";
import { GatewayManager } from "../src/gateway-manager.js";
import { SettingsService } from "../src/settings.js";
import { heavy } from "./heavy.js";
import { FakeRuntime } from "./fakes.js";

test("Core passes ingress and the adapter receiver to the boot hook, without changing hot activation", async t => {
  const h = new Harness({ runtime: new FakeRuntime() });
  t.after(() => h.stop());
  const calls: string[] = [];
  const makeChannel = () => ({ name: "matrix", async stop() {}, async send() {},
    async start() { calls.push("activation"); },
    async startAtBoot(this: { name: string }, receive: unknown, pins: unknown, control: unknown) {
      assert.equal(this.name, "matrix");
      assert.equal(typeof receive, "function");
      assert.ok(pins); assert.ok(control);
      calls.push("boot");
    },
  });
  h.addChannel(makeChannel());
  await h.start();
  await h.replaceGateway("matrix", makeChannel());
  assert.deepEqual(calls, ["boot", "activation"]);
});

test("a failed bundled Matrix factory is reported without withholding other gateways", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hayate-matrix-factory-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const broken = path.join(home, "matrix.mjs");
  const other = path.join(home, "other.mjs");
  await writeFile(broken, `export default { apiVersion: 1, create() { throw Error('invalid fixture config'); } };`);
  await writeFile(other, `export default { apiVersion: 1, create() { return { channel: { name: 'other', async start() {}, async stop() {}, async send() {} } }; } };`);
  const settings = new SettingsService(path.join(home, "settings.yaml"), {});
  await settings.load();
  const h = new Harness({ runtime: new FakeRuntime() });
  const manager = new GatewayManager(h, settings, { home, cwd: home, agent: "test" }, { matrix: broken, other });
  await manager.load();
  assert.deepEqual([...h.channels.keys()], ["other"]);
  assert.match(JSON.parse(manager.status()).errors.matrix, /Bundled Matrix gateway unavailable/);
});

test("real CLI serves authenticated API while Matrix login hangs and recovers without restart", heavy({ timeout: 35000 }), async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hayate-matrix-cli-"));
  let firstLogin = false;
  let healthy = false;
  let checkpointSeen = false;
  const matrix = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname.endsWith("/account/whoami")) {
      if (!firstLogin) { firstLogin = true; return; } // deliberately leave the first request hanging
      if (!healthy) { res.writeHead(503).end(); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ user_id: "@agent:test" }));
    } else if (url.pathname.endsWith("/sync")) {
      if (url.searchParams.get("timeout") !== "0") {
        checkpointSeen = url.searchParams.get("since") === "initial-sync";
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ next_batch: "initial-sync" }));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => matrix.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = matrix.address();
  assert.ok(address && typeof address === "object");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(API_SERVER_|MATRIX_|SLACK_|HAYATE_AGENT_|HERMES_)/.test(key)));
  const key = "isolated-matrix-startup-test";
  Object.assign(env, { HOME: home, HAYATE_AGENT_HOME: home, API_SERVER_HOST: "127.0.0.1", API_SERVER_PORT: "0", API_SERVER_KEY: key,
    MATRIX_HOMESERVER: `http://127.0.0.1:${address.port}`, MATRIX_ACCESS_TOKEN: "local-matrix-fixture", MATRIX_E2EE: "false" });
  await writeFile(path.join(home, "hayate-agent.yaml"), JSON.stringify({ agent: "matrix-fixture", softwareUpdates: { enabled: false },
    memory: { enabled: false }, dispatcher: { enabled: false }, mcp: { enabled: false }, loop: { drainSeconds: 1 } }));
  const child = spawn(process.execPath, ["dist/cli.js", "run", "--home", home, "--console"], { env, stdio: ["pipe", "pipe", "pipe"] });
  const ended = new Promise<void>(resolve => child.once("exit", () => resolve()));
  let output = "";
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { output += bytes; });
  const until = async (predicate: () => boolean, timeout = 12000) => {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      assert.ok(child.exitCode === null && Date.now() < deadline, output.slice(-3500));
      await sleep(20);
    }
  };
  try {
    await until(() => firstLogin && /Started and ready/.test(output));
    assert.doesNotMatch(output, /connected as @agent:test/);
    const port = /listening on 127\.0\.0\.1:(\d+)/.exec(output)?.[1];
    assert.ok(port);
    const capabilities = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/capabilities`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(2000) });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).agent, "matrix-fixture");
    };
    await capabilities();
    matrix.closeAllConnections(); // break the first hanging login, a real transport failure
    await until(() => /transport failed; retry/.test(output));
    await capabilities();
    healthy = true;
    await until(() => checkpointSeen);
    assert.equal(JSON.parse(await readFile(path.join(home, "matrix-sync.json"), "utf8")).since, "initial-sync");
    await capabilities();
  } finally {
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
    await ended;
    clearTimeout(kill);
    matrix.closeAllConnections();
    await new Promise<void>(resolve => matrix.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
  assert.equal(child.signalCode, null, "shutdown must not need SIGKILL while Matrix is polling");
});
