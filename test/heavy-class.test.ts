import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { heavy, heavyEnabled } from "./heavy.js";
// @ts-expect-error plain ESM runner script without declarations
import { heavyFiles, testPlan, pythonTestEnv } from "../scripts/test.mjs";

test("Python test selection preserves compatible PATH and uses installed macOS fallback without mutating caller", () => {
  const env = { PATH: "/usr/bin:/bin", HOME: "/fixture" };
  assert.equal(pythonTestEnv(env, "darwin", () => true), env);
  const attempts: string[] = [];
  const selected = pythonTestEnv(env, "darwin", (value: string) => { attempts.push(value); return value.startsWith("/opt/homebrew/bin:"); });
  assert.equal(selected.PATH, "/opt/homebrew/bin:/usr/bin:/bin");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(selected.HOME, env.HOME);
  assert.equal(attempts.length, 2);
  assert.throws(() => pythonTestEnv(env, "linux", () => false), /Python 3.11\+/);
  assert.throws(() => pythonTestEnv(env, "darwin", () => false), /no tests were skipped/);
});

test("heavy() skips outside the explicit heavy class and runs inside it", () => {
  assert.equal(heavyEnabled({}), false);
  assert.equal(heavyEnabled({ HAYATE_TEST_CLASS: "heavy" }), true);
  assert.match(heavy({ timeout: 5 }, {}).skip ?? "", /npm run test:heavy/);
  assert.equal(heavy({ timeout: 5 }, {}).timeout, 5);
  assert.deepEqual(heavy({ timeout: 5 }, { HAYATE_TEST_CLASS: "heavy" }), { timeout: 5 });
});

test("default npm test never inherits the heavy class; --heavy runs only heavy files serially", () => {
  const files = ["test/a.test.ts", "test/b.test.ts"];
  const read = (f: string) => f === "test/b.test.ts" ? 'import { heavy } from "./heavy.js";' : "";
  assert.deepEqual(heavyFiles(files, read), ["test/b.test.ts"]);
  const regular = testPlan([], { HAYATE_TEST_CLASS: "heavy", HAYATE_TEST_CONCURRENCY: "8" }, files);
  assert.equal(regular.env.HAYATE_TEST_CLASS, "", "a stray caller variable must not pull heavy tests into npm test");
  assert.equal(regular.concurrency, "8");
  assert.deepEqual(regular.files, files);
  const heavyRun = testPlan(["--heavy"], { HAYATE_TEST_CONCURRENCY: "8" }, files, read);
  assert.equal(heavyRun.env.HAYATE_TEST_CLASS, "heavy");
  assert.equal(heavyRun.concurrency, "1", "heavy tests run serially even when the caller asks for more");
  assert.deepEqual(heavyRun.files, ["test/b.test.ts"]);
});

// Guard, per test case: a test that boots a separate Hayate/SDK runtime process (tsx or
// the built dist CLI) directly or through a module-level helper must be marked heavy(),
// otherwise it silently re-enters every default run. Also catches an unmarked test
// added to a file that already contains other heavy tests.
const PROCESS = /(?:execPath|fork\()[\s\S]{0,200}?(?:["']--import["'],\s*["']tsx["']|--import=tsx|dist\/(?:cli|launcher)\.js)/;
const TEST_START = /^\s*(?:for \(.*\)\s*)?test\(/;
const HELPER = /^(?:export )?(?:async )?function (\w+)\(|^(?:export )?const (\w+) = (?:async )?(?:\(|function)/;
// Stub dist fixtures only (never a runtime) and this guard's own sample strings.
const STUB_ONLY = new Set(["software-updates.test.ts", "software-variants.test.ts", "heavy-class.test.ts"]);

export function unmarkedProcessTests(source: string): string[] {
  const lines = source.split("\n");
  const starts = lines.flatMap((line, index) => TEST_START.test(line) ? [index] : []);
  const preamble = lines.slice(0, starts[0] ?? lines.length);
  // Module-level helpers that start a runtime (e.g. child(), run(), send()).
  const helpers: string[] = [];
  let current: { name: string; body: string[] } | undefined;
  const flush = () => { if (current && PROCESS.test(current.body.join("\n"))) helpers.push(current.name); };
  for (const line of preamble) {
    const match = HELPER.exec(line);
    if (match) { flush(); current = { name: match[1] ?? match[2], body: [] }; }
    current?.body.push(line);
  }
  flush();
  return starts.flatMap((start, n) => {
    const body = lines.slice(start, starts[n + 1] ?? lines.length).join("\n");
    const starts_process = PROCESS.test(body) || helpers.some(name => new RegExp(`\\b${name}\\(`).test(body));
    return starts_process && !/\bheavy\(/.test(lines[start]) ? [lines[start].trim().slice(0, 100)] : [];
  });
}

test("guard detects an unmarked process test even inside an already-heavy file", () => {
  const helper = 'async function child() { return spawn(process.execPath, ["--import", "tsx", "x.ts"]); }';
  assert.deepEqual(unmarkedProcessTests(`${helper}\ntest("light", () => {});\ntest("marked", heavy(), async () => { await child(); });`), []);
  assert.deepEqual(unmarkedProcessTests(`${helper}\ntest("marked", heavy(), async () => { await child(); });\ntest("sneaky", async () => { await child(); });`), ['test("sneaky", async () => { await child(); });']);
  assert.deepEqual(unmarkedProcessTests('test("direct", async () => {\n  await exec(process.execPath, ["dist/cli.js", "--help"]);\n});'), ['test("direct", async () => {']);
});

test("every test that starts a real runtime process belongs to the heavy class", () => {
  const offenders = readdirSync("test").filter(name => name.endsWith(".test.ts") && !STUB_ONLY.has(name))
    .flatMap(name => unmarkedProcessTests(readFileSync(`test/${name}`, "utf8")).map(line => `${name}: ${line}`));
  assert.deepEqual(offenders, []);
});

test("the runner executes tests from a checkout path that needs URL percent-encoding", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy runner "));
  try {
    const checkout = path.join(root, "My Projects", "core");
    mkdirSync(path.join(checkout, "scripts"), { recursive: true }); mkdirSync(path.join(checkout, "test"));
    cpSync("scripts/test.mjs", path.join(checkout, "scripts/test.mjs"));
    writeFileSync(path.join(checkout, "test/probe.test.ts"), 'import { test } from "node:test";\ntest("probe", () => { throw Error("probe ran"); });\n');
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    // The temporary checkout borrows this checkout's dependencies (tsx) read-only.
    symlinkSync(realpathSync("node_modules"), path.join(checkout, "node_modules"), "dir");
    const result = spawnSync(process.execPath, ["scripts/test.mjs"], { cwd: checkout, env, encoding: "utf8" });
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `runner must execute the failing probe instead of exiting green:\n${output}`);
    assert.match(output, /probe ran/, "the probe test itself executed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
