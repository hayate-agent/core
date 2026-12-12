import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
// The selector is a Node ESM development script, not part of the shipped runtime.
import { selectTests, changedFiles, lockedPluginChanges, npmScriptFiles, typeOnlyModule } from '../scripts/test-targeted.mjs';

// Fixture-only plugin names. The builtin lock generator scans Core test files for literal
// builtin-plugins imports and requires each to exist upstream; a synthetic name written as a
// literal import here once blocked every lock refresh (and with it the exact-pair gate).
const BUILTIN = ['builtin', 'plugins'].join('-');

function fixture(t: any, files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'test-selector-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), source);
  }
  return root;
}
const sources = {
  'src/leaf.ts': 'export const value = 1;',
  'src/barrel.ts': 'export { value } from "./leaf.js";',
  'src/consumer.ts': 'import { value } from "./barrel.js";',
  'test/causal.test.ts': 'import "../src/consumer.js";',
  'test/dynamic.test.ts': 'await import("../src/leaf.js");',
  'test/type.test.ts': 'type T = import("../src/leaf.js").T;',
  'test/unrelated.test.ts': 'export {};',
};

test('selects causal transitive, re-exported and literal dynamic importers, not type references or unrelated tests', t => {
  const root = fixture(t, sources);
  const result = selectTests(root, ['src/leaf.ts']);
  assert.equal(result.mode, 'targeted');
  assert.match(result.reason, /src\/leaf\.ts: 2 test/);
  // `import("...").T` is a type position, erased at runtime; the typecheck covers it.
  assert.deepEqual(result.tests, ['test/causal.test.ts', 'test/dynamic.test.ts']);
  // Removing the causal edge must remove the corresponding test from the selection.
  writeFileSync(path.join(root, 'src/barrel.ts'), 'export {};');
  assert.deepEqual(selectTests(root, ['src/leaf.ts']).tests, ['test/dynamic.test.ts']);
});

test('type reference expressions are not runtime edges, real dynamic imports still are', t => {
  // A barrel keeps the leaf's file name out of the tests, so only import edges can select them.
  const root = fixture(t, {
    'src/leaf.ts': 'export const value = 1; export type T = 1;',
    'src/barrel.ts': 'export { value } from "./leaf.js"; export type { T } from "./leaf.js";',
    'test/param.test.ts': 'function f(x: import("../src/barrel.js").T) {}',
    'test/generic.test.ts': 'let x: Array<import( "../src/barrel.js" ) . T> = [];',
    'test/dynamic.test.ts': 'const m = await import("../src/barrel.js"); m.value;',
    'test/then.test.ts': 'import("../src/barrel.js").then(m => m.value);',
    'test/catch.test.ts': 'import ("../src/barrel.js") . catch(() => {});',
    'test/call.test.ts': 'import("../src/barrel.js").anything();',
  });
  assert.deepEqual(selectTests(root, ['src/leaf.ts']).tests, ['test/call.test.ts', 'test/catch.test.ts', 'test/dynamic.test.ts', 'test/then.test.ts']);
});

test('a type-only source module without importers is covered by the typecheck, not the full suite', t => {
  const typeOnly = [
    'export type A = { a: 1 };',
    'export interface B { b: string; nested: { c: number } }',
    'import type { X } from "./x.js";\nexport type { X };\nexport type Y = X | { y: 1 } & { z: 2 };',
    '/** doc */\n// note\nexport declare type Z = string;\nexport {};',
    'import { type P, type Q as R } from "./p.js";\nexport interface S extends P { r: R }',
  ];
  for (const source of typeOnly) assert.equal(typeOnlyModule(source), true, source);
  const runtime = [
    'export const a = 1;', 'export function f() {}', 'export class C {}', 'export enum E { A }', 'export default 1;',
    'export type A = 1;\nexport const b = 2;', 'import { P } from "./p.js";\nexport type A = P;', 'import "./side-effect.js";',
    'export * from "./x.js";', 'export { a } from "./x.js";', 'export type A = 1', 'console.log(1);', 'declare const x: number; x;',
    'export namespace N { export const v = 1 }',
  ];
  for (const source of runtime) assert.equal(typeOnlyModule(source), false, source);
  const root = fixture(t, { ...sources, 'src/contract.ts': 'export interface Contract { id: string }', 'src/uncovered.ts': 'export const live = 1;' });
  const contract = selectTests(root, ['src/contract.ts']);
  assert.equal(contract.mode, 'targeted');
  assert.match(contract.reason, /src\/contract\.ts: type-only, covered by typecheck/);
  assert.equal(selectTests(root, ['src/uncovered.ts']).mode, 'full');
});

test('type-only imports and exports are not runtime edges (typecheck covers them)', t => {
  const root = fixture(t, {
    'src/leaf.ts': 'export type T = 1; export class E extends Error {}',
    'src/types-only.ts': 'import type { T } from "./leaf.js";\nexport type { T } from "./leaf.js";',
    'src/braces-types.ts': 'import { type T } from "./leaf.js";',
    'src/mixed.ts': 'import { type T, E } from "./leaf.js";',
    'test/types-only.test.ts': 'import "../src/types-only.js";',
    'test/braces.test.ts': 'import "../src/braces-types.js";',
    'test/mixed.test.ts': 'import "../src/mixed.js";',
    'test/default.test.ts': 'import E from "../src/leaf.js";',
  });
  assert.deepEqual(selectTests(root, ['src/leaf.ts']).tests, ['test/default.test.ts', 'test/mixed.test.ts']);
});

test('development evidence selects only its literal readers, not the full suite', t => {
  const root = fixture(t, { ...sources, 'development-evidence/run.json': '{}', 'test/evidence.test.ts': 'readFileSync("development-evidence/run.json");' });
  assert.deepEqual(selectTests(root, ['development-evidence/run.json']), { mode: 'targeted', reason: 'Changed modules, transitive importers and literal references (development-evidence/run.json: 1 test(s))', tests: ['test/evidence.test.ts'] });
});

test('handles cycles, changed tests, union and deterministic deduplication', t => {
  const root = fixture(t, { ...sources, 'src/leaf.ts': 'import "./barrel.js";' });
  assert.deepEqual(selectTests(root, ['test/unrelated.test.ts']).tests, ['test/unrelated.test.ts']);
  assert.deepEqual(selectTests(root, ['src/barrel.ts', 'src/leaf.ts', 'src/leaf.ts']).tests,
    ['test/causal.test.ts', 'test/dynamic.test.ts']);
  assert.equal(selectTests(root, []).mode, 'none');
});

test('only genuinely unknowable changes force the full suite; uncovered source too', t => {
  const root = fixture(t, { ...sources, 'src/uncovered.ts': 'export const live = 1;' });
  for (const file of ['package-lock.json', 'tsconfig.json', 'package.json', 'src/deleted.ts', 'docs/deleted.md', 'test/fixtures/deleted.json', '.forgejo/workflows/deleted.yml', 'src/locales/deleted.json', 'src/uncovered.ts', 'bin/unknown.sh', 'plugins.lock.json']) {
    const result = selectTests(root, ['src/leaf.ts', file]);
    assert.equal(result.mode, 'full', file);
    assert.ok(result.reason.includes(file), file);
    assert.deepEqual(result.tests, Object.keys(sources).filter(f => f.startsWith('test/')).sort());
  }
});

test('contract modules, JSON, docs and workflows select only their real readers', t => {
  const root = fixture(t, { ...sources,
    'src/cli.ts': 'import "./leaf.js";', 'src/locales/de.json': '{}', 'src/language.ts': 'import de from "./locales/de.json" with { type: "json" };',
    'test/cli.test.ts': 'spawn(node, ["dist/cli.js"]);', 'test/lang.test.ts': 'import "../src/language.js";',
    'test/docs.test.ts': 'readFile("docs/development.md")', 'test/pkg.test.ts': 'readFile("package.json")',
    'test/heavy-class.test.ts': 'export {};', 'test/test-targeted.test.ts': 'export {};',
    'docs/development.md': '#', 'docs/unreferenced.md': '#', '.forgejo/workflows/x.yml': 'on: {}', 'package.json': '{}',
  });
  const pick = (file: string) => selectTests(root, [file]);
  // A contract module is selected by its importers and by tests running its built entry, not everything.
  assert.deepEqual(pick('src/cli.ts').tests, ['test/cli.test.ts', 'test/heavy-class.test.ts', 'test/test-targeted.test.ts']);
  assert.deepEqual(pick('src/locales/de.json').tests, ['test/heavy-class.test.ts', 'test/lang.test.ts', 'test/test-targeted.test.ts']);
  assert.deepEqual(pick('docs/development.md').tests, ['test/docs.test.ts', 'test/heavy-class.test.ts', 'test/test-targeted.test.ts']);
  // Unreferenced documentation or workflow changes run only the smoke guards.
  assert.deepEqual(pick('docs/unreferenced.md').tests, ['test/heavy-class.test.ts', 'test/test-targeted.test.ts']);
  assert.equal(pick('.forgejo/workflows/x.yml').mode, 'targeted');
});

test('tests with runtime-computed module paths are selected by every source and plugin change', t => {
  const root = fixture(t, { ...sources,
    'src/builtin-plugins/validator.ts': 'export {};', 'src/plugins.ts': 'export {};',
    'test/artifact.test.ts': 'const artifact = (f: string) => new URL(`../dist/${f}.js`, import.meta.url).href; await import(artifact("builtin-plugins/validator"));',
    'test/variable.test.ts': 'const m = "../src/plugins.js"; await import(m);', 'docs/unreferenced.md': '#',
    'test/validator.test.ts': `import "../src/${BUILTIN}/validator.js";`,
  });
  for (const file of ['src/builtin-plugins/validator.ts', 'src/leaf.ts']) {
    const result = selectTests(root, [file]);
    assert.ok(result.tests.includes('test/artifact.test.ts'), file);
    assert.ok(result.tests.includes('test/variable.test.ts'), file);
    assert.ok(!result.tests.includes('test/unrelated.test.ts'), file);
  }
  const lock = selectTests(root, ['plugins.lock.json'], { lockDiff: () => ['validator.ts'] });
  assert.ok(lock.tests.includes('test/artifact.test.ts'));
  // An untraceable test is not coverage: uncovered source still forces the full suite.
  writeFileSync(path.join(root, 'src/uncovered.ts'), 'export const live = 1;');
  assert.equal(selectTests(root, ['src/uncovered.ts']).mode, 'full');
  // Non-source changes do not need them.
  assert.ok(!selectTests(root, ['docs/unreferenced.md']).tests.includes('test/artifact.test.ts'));
});

test('literal references are followed through shared helpers to the tests importing them', t => {
  const root = fixture(t, { ...sources,
    'test/fixtures/child.ts': 'export {};', 'test/fixtures/data.json': '{}',
    'test/helper.ts': 'spawn(process.execPath, ["test/fixtures/child.ts"]); readFile("data.json");',
    'test/uses-helper.test.ts': 'import "./helper.js";', 'test/direct.test.ts': 'spawn("test/fixtures/child.ts");',
  });
  for (const file of ['test/fixtures/child.ts', 'test/fixtures/data.json']) {
    const result = selectTests(root, [file]);
    assert.ok(result.tests.includes('test/uses-helper.test.ts'), file);
    assert.ok(!result.tests.includes('test/helper.ts'), 'helpers are not runnable tests');
    assert.ok(!result.tests.includes('test/unrelated.test.ts'), file);
  }
  assert.ok(selectTests(root, ['test/fixtures/child.ts']).tests.includes('test/direct.test.ts'));
});

test('source changes reach tests that execute a fixture importing the source', t => {
  const root = fixture(t, { ...sources,
    'src/scheduler.ts': 'export {};', 'test/fixtures/probe.ts': 'import "../../src/scheduler.js";',
    'test/timeout.test.ts': 'spawn(node, ["--import", "tsx", "test/fixtures/probe.ts"]);',
    'test/spawn-helper.ts': 'export const run = () => spawn("fixtures/probe.ts");', 'test/via-helper.test.ts': 'import "./spawn-helper.js";',
  });
  const result = selectTests(root, ['src/scheduler.ts']);
  assert.equal(result.mode, 'targeted');
  assert.ok(result.tests.includes('test/timeout.test.ts'));
  assert.ok(result.tests.includes('test/via-helper.test.ts'));
  assert.ok(!result.tests.includes('test/unrelated.test.ts'));
});

test('directory-wide guards are selected by every change below the directory they enumerate', t => {
  const root = fixture(t, { ...sources,
    'test/no-sqlite.test.ts': 'import { readdir } from "node:fs/promises"; async function inspect(d: string) { await readdir(d); } await inspect("src");',
    'test/docs-links.test.ts': 'readdirSync(path.join(root, "docs/guides"));',
    'docs/guides/a.md': '#', 'docs/other.md': '#',
  });
  const leaf = selectTests(root, ['src/leaf.ts']);
  assert.ok(leaf.tests.includes('test/no-sqlite.test.ts'));
  assert.ok(!leaf.tests.includes('test/docs-links.test.ts'));
  assert.ok(selectTests(root, ['docs/guides/a.md']).tests.includes('test/docs-links.test.ts'));
  assert.ok(!selectTests(root, ['docs/other.md']).tests.includes('test/docs-links.test.ts'));
  // A walker is not coverage of its own: uncovered source still forces the full suite.
  writeFileSync(path.join(root, 'src/uncovered.ts'), 'export const live = 1;');
  assert.equal(selectTests(root, ['src/uncovered.ts']).mode, 'full');
});

test('scripts run by npm (build, asset copy, materialize, runner) force the full suite', t => {
  const root = fixture(t, { ...sources,
    'package.json': JSON.stringify({ scripts: { build: 'tsc && node scripts/copy-assets.mjs', pretest: 'npm run build', 'plugins:materialize': 'node scripts/materialize.mjs' } }),
    'scripts/copy-assets.mjs': 'export {};', 'scripts/materialize.mjs': 'export {};', 'scripts/other.mjs': 'export {};',
    'test/other.test.ts': 'import "../scripts/other.mjs";',
  });
  assert.deepEqual([...npmScriptFiles(root)].sort(), ['scripts/copy-assets.mjs', 'scripts/materialize.mjs']);
  for (const file of ['scripts/copy-assets.mjs', 'scripts/materialize.mjs']) assert.equal(selectTests(root, [file]).mode, 'full', file);
  // A script that npm does not run is selected through its importers only.
  assert.equal(selectTests(root, ['scripts/other.mjs']).mode, 'targeted');
});

test('a plugins lock selects tests of the plugin files whose locked bytes changed; revision bumps select none', t => {
  const root = fixture(t, { ...sources,
    'src/builtin-plugins/review.ts': 'export {};', 'src/builtin-plugins/matrix.ts': 'export {};',
    'src/harness.ts': `import "./${BUILTIN}/review.js";`, 'test/review.test.ts': 'import "../src/harness.js";',
    'test/matrix.test.ts': `import "../src/${BUILTIN}/matrix.js";`,
  });
  const before = { revision: 'a', files: { 'review.ts': '1', 'matrix.ts': '1' } };
  assert.deepEqual(lockedPluginChanges(before, { revision: 'b', files: { 'review.ts': '1', 'matrix.ts': '1' } }), []);
  assert.deepEqual(lockedPluginChanges(before, { revision: 'b', files: { 'review.ts': '2', 'matrix.ts': '1', 'new.ts': '3' } }), ['new.ts', 'review.ts']);
  const review = selectTests(root, ['plugins.lock.json'], { lockDiff: () => ['review.ts'] });
  assert.equal(review.mode, 'targeted');
  assert.ok(review.tests.includes('test/review.test.ts')); assert.ok(!review.tests.includes('test/matrix.test.ts'));
  assert.equal(selectTests(root, ['plugins.lock.json'], { lockDiff: () => [] }).tests.includes('test/review.test.ts'), false);
  // Python and other non-TypeScript plugins have no import graph: full suite.
  writeFileSync(path.join(root, 'src/builtin-plugins/query.py'), 'pass');
  assert.equal(selectTests(root, ['plugins.lock.json'], { lockDiff: () => ['query.py'] }).mode, 'full');
  // A changed plugin without traceable tests is uncovered source: full suite.
  writeFileSync(path.join(root, 'src/builtin-plugins/orphan.ts'), 'export {};');
  assert.equal(selectTests(root, ['plugins.lock.json'], { lockDiff: () => ['orphan.ts'] }).mode, 'full');
  // A changed plugin that is not materialized cannot be traced: full suite.
  assert.equal(selectTests(root, ['plugins.lock.json'], { lockDiff: () => ['absent.ts'] }).mode, 'full');
});

test('git discovery includes staged, unstaged, untracked, deleted and both rename paths; base includes committed changes', t => {
  const root = fixture(t, { ...sources, 'src/delete.ts': 'export {};' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  // Fixture-only commits, never in the task worktree or a foreign checkout.
  git('-c', 'user.name=Example Developer', '-c', 'user.email=developer@example.org', 'commit', '-qm', 'fixture');
  const base = git('rev-parse', 'HEAD').trim();
  writeFileSync(path.join(root, 'src/leaf.ts'), 'export const value = 2;');
  git('add', '.');
  git('-c', 'user.name=Example Developer', '-c', 'user.email=developer@example.org', 'commit', '-qm', 'fixture change');
  git('mv', 'src/barrel.ts', 'src/renamed.ts');
  writeFileSync(path.join(root, 'src/consumer.ts'), 'export {};');
  writeFileSync(path.join(root, 'test/new name.test.ts'), 'export {};');
  rmSync(path.join(root, 'src/delete.ts'));
  assert.deepEqual(changedFiles(root).sort(), ['src/barrel.ts', 'src/consumer.ts', 'src/delete.ts', 'src/renamed.ts', 'test/new name.test.ts']);
  assert.ok(changedFiles(root, base).includes('src/leaf.ts'));
  assert.equal(selectTests(root, changedFiles(root)).mode, 'full');
  assert.throws(() => changedFiles(root, 'missing-base'));
});

test('runner actually executes selected tests, propagates failures, and stops on prerequisite failure', t => {
  const root = fixture(t, {
    'scripts/materialize-plugins.mjs': 'process.exitCode = 0;',
    'test/pass.test.ts': `import test from 'node:test';
      import assert from 'node:assert/strict';
      test('pass', () => {
        assert.equal(process.env.UV_THREADPOOL_SIZE, '1');
        assert.equal(process.env.GOMAXPROCS, '1');
        assert.ok(process.execArgv.includes('--v8-pool-size=1'));
        assert.ok(process.execArgv.includes('--test-concurrency=1'));
        assert.ok(process.execArgv.some(arg => /^--test-timeout=\\d+$/.test(arg)), process.execArgv.join(' '));
      });`,
    'test/other.test.ts': 'import test from "node:test"; test("other selected test", () => {});',
    'test/fail.test.ts': 'import test from "node:test"; test("fail", () => { throw Error("causal failure"); });',
  });
  symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
  // The spec reporter drops exitCode/signal for failed test processes; keep them in assertion output.
  const env = { ...process.env, UV_THREADPOOL_SIZE: '1', GOMAXPROCS: '1',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --v8-pool-size=1 --test-reporter=tap` };
  delete env.NODE_TEST_CONTEXT; // Exercise a genuine CLI invocation outside the parent test runner.
  const run = (...files: string[]) => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { main } from ${JSON.stringify(new URL('../scripts/test-targeted.mjs', import.meta.url).href)}; process.env.UV_THREADPOOL_SIZE = '8'; process.env.GOMAXPROCS = '8'; process.exitCode = main(${JSON.stringify(files)}, ${JSON.stringify(root)});`,
  ], { env, encoding: 'utf8' });
  const passed = run('test/pass.test.ts', 'test/other.test.ts');
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /other selected test/);
  assert.match(passed.stdout, /# pass 2/);
  // A hung test is cancelled by name at the per-test deadline instead of stalling the job.
  writeFileSync(path.join(root, 'test/hang.test.ts'), 'import test from "node:test"; test("hangs forever", () => new Promise(() => setInterval(() => {}, 1000)));');
  const started = Date.now();
  const hung = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { main } from ${JSON.stringify(new URL('../scripts/test-targeted.mjs', import.meta.url).href)}; process.exitCode = main(${JSON.stringify(['test/hang.test.ts'])}, ${JSON.stringify(root)});`,
  ], { env: { ...env, HAYATE_TEST_TIMEOUT_MS: '1500' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(hung.status, 1, hung.stdout + hung.stderr);
  assert.match(hung.stdout, /not ok \d+ - hangs forever/);
  assert.match(hung.stdout, /timed out after 1500ms/);
  assert.ok(Date.now() - started < 30_000, 'the deadline, not the outer timeout, ended the run');
  const failed = run('test/fail.test.ts');
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout + failed.stderr, /causal failure/);
  // CI shards partition the selection: every selected file runs in exactly one shard.
  const shardRun = (shard: string) => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { main } from ${JSON.stringify(new URL('../scripts/test-targeted.mjs', import.meta.url).href)}; process.exitCode = main(${JSON.stringify(['--shard', shard, 'test/pass.test.ts', 'test/other.test.ts'])}, ${JSON.stringify(root)});`,
  ], { env, encoding: 'utf8' });
  const shards = ['1/2', '2/2'].map(shardRun);
  for (const part of shards) assert.equal(part.status, 0, part.stdout + part.stderr);
  const ran = shards.map(part => (part.stdout.match(/^ok \d+ - (pass|other selected test)$/gm) ?? []).length);
  assert.deepEqual(ran, [1, 1], shards.map(part => part.stdout).join('\n'));
  writeFileSync(path.join(root, 'scripts/materialize-plugins.mjs'), 'process.exitCode = 23;');
  writeFileSync(path.join(root, 'test/pass.test.ts'), 'throw Error("must not run after prerequisite failure");');
  const prerequisiteFailed = run('test/pass.test.ts');
  assert.equal(prerequisiteFailed.status, 23, prerequisiteFailed.stdout + prerequisiteFailed.stderr);
  assert.doesNotMatch(prerequisiteFailed.stdout + prerequisiteFailed.stderr, /must not run after prerequisite failure/);
});

test('CLI list is executable without materialization, rejects bad options and supports concrete test paths', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/test-targeted.mjs', ...args], { encoding: 'utf8' });
  const result = run('--list', 'test/test-targeted.test.ts');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).tests, ['test/heavy-class.test.ts', 'test/test-targeted.test.ts']);
  const unknown = run('--list', 'not-a-known-contract');
  assert.equal(JSON.parse(unknown.stdout).mode, 'full');
  for (const args of [['--base'], ['--typo'], ['--base', 'HEAD', 'src/leaf.ts'], ['--concurrency', '99'], ['--shard', '3/2'], ['--shard', '1'], ['--changed-plugins', 'x.ts', 'src/leaf.ts']]) {
    assert.equal(run(...args).status, 1);
  }
});
