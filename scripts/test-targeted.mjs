import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const posix = value => value.split(path.sep).join('/');
function filesUnder(root, dir) {
  if (!existsSync(path.join(root, dir))) return [];
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const file = `${dir}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(root, file) : [file];
  });
}

// Deliberately local: no persisted dependency index, execution of source, or CI policy changes.
// Selection is causal and conservative: a test is selected when it imports a changed module
// (transitively, including JSON imports) or names a changed file literally (fixtures, docs,
// generated plugins). Only genuinely unknowable changes fall back to the full suite.
const SMOKE = ['test/heavy-class.test.ts', 'test/test-targeted.test.ts'];
/** Repository scripts referenced by package.json npm scripts (build, test, materialize, copy-assets). */
export function npmScriptFiles(root) {
  try {
    const scripts = Object.values(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts ?? {});
    return new Set(scripts.flatMap(command => [...String(command).matchAll(/(?:^|\s)((?:scripts|bin)\/[\w./-]+\.(?:mjs|cjs|js|ts|sh|py))/g)].map(match => match[1])));
  } catch { return new Set(); }
}

/** Default per-test deadline (ms) for CI runs. */
export const TEST_TIMEOUT_MS = Number(process.env.HAYATE_TEST_TIMEOUT_MS) > 0 ? Number(process.env.HAYATE_TEST_TIMEOUT_MS) : 480_000;

/** True when a TypeScript module declares only types, so nothing is emitted at runtime.
 *  Conservative: every statement must be an interface, a `;`-terminated type alias, a
 *  type-only import/export or `export {}`; anything else counts as runtime code. */
export function typeOnlyModule(source) {
  let rest = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // Index just after the bracket that closes the one at `open`, or -1.
  const close = open => {
    let depth = 0;
    for (let i = open; i < rest.length; i++) {
      if ('{(['.includes(rest[i])) depth++;
      else if ('})]'.includes(rest[i]) && --depth === 0) return i + 1;
    }
    return -1;
  };
  // Index just after the first `;` outside brackets, or -1.
  const statementEnd = from => {
    let depth = 0;
    for (let i = from; i < rest.length; i++) {
      if ('{(['.includes(rest[i])) depth++;
      else if ('})]'.includes(rest[i])) depth--;
      else if (rest[i] === ';' && depth === 0) return i + 1;
    }
    return -1;
  };
  for (;;) {
    rest = rest.trimStart();
    if (!rest) return true;
    let end = -1;
    const iface = rest.match(/^(?:export\s+)?(?:declare\s+)?interface\s+[\w$]+[^{;]*\{/);
    if (iface) end = close(iface[0].length - 1);
    else if (/^(?:export\s+)?(?:declare\s+)?type\s+[\w$]+/.test(rest) ||
      /^import\s+type\s/.test(rest) || /^export\s+type\s*[{*]/.test(rest) ||
      /^import\s*\{(?:\s*type\s+[\w$]+(?:\s+as\s+[\w$]+)?\s*,?)+\s*\}\s*from\s/.test(rest) ||
      /^export\s*\{\s*\}\s*;/.test(rest)) end = statementEnd(0);
    if (end < 0) return false;
    rest = rest.slice(end);
  }
}

export function selectTests(root, changed, options = {}) {
  options = { npmScripts: npmScriptFiles(root), ...options };
  const files = ['src', 'test', 'scripts'].flatMap(dir => filesUnder(root, dir));
  const modules = new Set(files.filter(file => /\.(ts|mjs|json)$/.test(file)));
  const tests = files.filter(file => /^test\/[^/]+\.test\.ts$/.test(file)).sort();
  const full = reason => ({ mode: 'full', reason, tests });
  if (!changed.length) return { mode: 'none', reason: 'No changed files', tests: [] };
  const sources = new Map([...modules].map(file => [file, readFileSync(path.join(root, file), 'utf8')]));
  const reverse = new Map();
  const edge = (from, to) => { if (!reverse.has(to)) reverse.set(to, new Set()); reverse.get(to).add(from); };
  for (const [file, source] of sources) {
    if (file.endsWith('.json')) continue;
    // Literal import/export-from, side-effect imports, import types and dynamic import/require.
    // Comments/string examples may over-select; this is a conservative local heuristic, not a bundler.
    const imports = /\b(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s*)["'](\.[^"'\r\n]+)["']/g;
    // Type-only imports/exports (`import type`, or braces listing only `type X` specifiers) are
    // erased at runtime; the typecheck that precedes every test run covers them.
    // `import("./x.js").Name` in a type position is erased at runtime as well. A promise
    // continuation (`.then/.catch/.finally`) or any call is a real dynamic import and stays.
    const runtimeSource = source.replace(/\bimport\s*\(\s*["'][^"'\r\n]+["']\s*\)\s*\.\s*(?!(?:then|catch|finally)\b)[A-Za-z_$][\w$]*(?![\w$])(?!\s*\()/g, '').replace(/\b(import|export)\s+(type\s+)?(\{[^}]*\}|\*\s+as\s+\w+|\w+)\s*from\s*["'][^"'\r\n]+["']/g, (statement, _kind, typeOnly, clause) =>
      typeOnly || (clause.startsWith('{') && clause.slice(1, -1).split(',').map(part => part.trim()).filter(Boolean).every(part => /^type\s/.test(part)) && /\S/.test(clause.slice(1, -1))) ? '' : statement);
    for (const match of runtimeSource.matchAll(imports)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      const resolved = [target, target.replace(/\.js$/, '.ts'), `${target}.ts`, `${target}/index.ts`].find(candidate => modules.has(candidate));
      if (resolved) edge(file, resolved);
    }
  }
  // Test-side helpers and fixtures are often executed or read by name (spawn("test/fixtures/x.ts")),
  // not imported. Those literal references are edges too, so source -> fixture -> test is followed.
  for (const helper of modules) {
    if (!helper.startsWith('test/') || /\.test\.ts$/.test(helper)) continue;
    const names = [helper, helper.replace(/^test\//, ''), path.posix.basename(helper)];
    for (const [reader, source] of sources) if (reader !== helper && reader.startsWith('test/') && names.some(name => source.includes(name))) edge(reader, helper);
  }
  // Tests whose module paths are computed at runtime (import(variable), new URL(`../dist/${x}`))
  // cannot be traced to a source file. They are cheap and few, so every source change selects them.
  const untraceable = [...sources].filter(([file, source]) => file.startsWith('test/') && /\bimport\s*\((?!\s*["'])|\bdist\/\$\{|path\.join\([^)]*["']dist\//.test(source)).map(([file]) => file);
  // Tests that enumerate a repository directory (readdir/glob/ls-files over a literal "src", "docs/x", ...;
  // test/ itself is guarded by the always-run heavy-class smoke test)
  // guard every file below it (e.g. "no SQLite import anywhere in src"), without naming any of them.
  const walkers = [...sources].flatMap(([file, source]) => {
    if (!file.startsWith('test/') || !/\b(?:readdir|readdirSync|opendir|opendirSync|glob|globSync)\b|ls-files/.test(source)) return [];
    const dirs = [...source.matchAll(/["'`](?:\.\.?\/)?((?:src|docs|scripts|\.forgejo)(?:\/[\w.\/-]*)?)\/?["'`]/g)].map(match => match[1].replace(/\/$/, ''));
    return dirs.length ? [[file, [...new Set(dirs)]]] : [];
  });
  const walkersOf = file => walkers.filter(([, dirs]) => dirs.some(dir => file.startsWith(`${dir}/`))).map(([test]) => test);
  const closure = start => { const seen = new Set(start); for (const current of seen) for (const importer of reverse.get(current) ?? []) seen.add(importer); return seen; };
  // A test that names a file (path or basename) reads/executes it directly, e.g. fixtures,
  // docs, package.json, workflows, scripts and the built CLI entry of a source file.
  const mentions = file => {
    const names = new Set([file, path.posix.basename(file)]);
    if (/^src\/.*\.ts$/.test(file)) names.add(file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js'));
    const readers = [...sources].filter(([candidate, source]) => candidate.startsWith('test/') && [...names].some(name => source.includes(name))).map(([candidate]) => candidate);
    // A reader may be a shared helper; the tests importing it (transitively) are the real readers.
    const reached = closure(readers);
    return tests.filter(test => reached.has(test));
  };
  const selected = new Set(SMOKE.filter(test => tests.includes(test)));
  const reasons = [];
  for (const file of new Set(changed)) {
    // package.json carries dependencies and the build/test scripts: every test can depend on it.
    if (file === 'package-lock.json' || file === 'tsconfig.json' || file === 'package.json') return full(`Toolchain/dependency change: ${file}`);
    // Scripts run by npm (build, copy-assets, materialize, test runner) produce artifacts every
    // test may load; their effect is not traceable through imports.
    if (options.npmScripts?.has(file)) return full(`Build/test pipeline script: ${file}`);
    if (file === 'plugins.lock.json') {
      // Generated builtin plugins: the lock names the plugin files whose bytes changed.
      const changedPlugins = options.lockDiff?.(file);
      if (!changedPlugins) return full(`Plugins lock without a computable diff: ${file}`);
      // Only TypeScript plugins have an import graph; Python and other assets are copied at build time.
      const untyped = changedPlugins.filter(name => !name.endsWith('.ts'));
      if (untyped.length) return full(`Plugins lock with non-TypeScript plugin files: ${untyped.join(', ')}`);
      const generated = changedPlugins.map(name => `src/builtin-plugins/${name}`);
      // Generated sources must be materialized, otherwise their importers are invisible.
      if (generated.some(g => !modules.has(g))) return full(`Plugins lock with unmaterialized plugin sources: ${file}`);
      for (const g of generated) {
        // Same rule as any source file: traceable coverage or the full suite.
        const covered = new Set([...tests.filter(test => closure([g]).has(test)), ...mentions(g)]);
        if (!covered.size) return full(`No static test coverage: ${g}`);
        for (const test of [...covered, ...walkersOf(g)]) selected.add(test);
      }
      for (const test of mentions(file)) selected.add(test);
      if (changedPlugins.length) for (const test of untraceable) selected.add(test);
      reasons.push(`${file}: ${changedPlugins.length} plugin file(s)`);
      continue;
    }
    // A deleted path may have been read under a computed name: not traceable.
    if (!existsSync(path.join(root, file))) return full(`Deleted file: ${file}`);
    const affected = new Set(modules.has(file) ? tests.filter(test => closure([file]).has(test)) : []);
    for (const test of mentions(file)) affected.add(test);
    // Docs and recorded development evidence are data: only tests that name them read them.
    if (/^(?:docs|development-evidence)\/|\.md$/.test(file) || file.startsWith('.forgejo/') || file.startsWith('test/fixtures/') || modules.has(file) || /^src\/locales\//.test(file)) {
      // Coverage is judged on traceable tests only; runtime-path tests are added afterwards.
      // A module of only types, interfaces and type re-exports has no runtime behavior: the typecheck
      // that precedes every test run covers it completely.
      if (!affected.size && modules.has(file) && file.startsWith('src/') && typeOnlyModule(sources.get(file) ?? '')) {
        reasons.push(`${file}: type-only, covered by typecheck`);
        continue;
      }
      if (!affected.size && modules.has(file) && file.startsWith('src/')) return full(`No static test coverage: ${file}`);
      // Runtime-path tests and directory walkers are added afterwards; they never count as coverage.
      if (file.startsWith('src/')) for (const test of untraceable) affected.add(test);
      for (const test of walkersOf(file)) affected.add(test);
      for (const test of affected) selected.add(test);
      reasons.push(`${file}: ${affected.size} test(s)`);
      continue;
    }
    // Anything else (unknown, deleted, binaries, other tool files) is not traceable.
    return full(`Unknown, deleted or non-module change: ${file}`);
  }
  if (selected.size >= tests.length) return full('Every test is affected');
  return { mode: 'targeted', reason: `Changed modules, transitive importers and literal references (${reasons.join('; ')})`, tests: [...selected].sort() };
}

/** Plugin files whose locked hash differs between two plugins.lock.json versions. */
export function lockedPluginChanges(before, after) {
  const a = before?.files ?? {}, b = after?.files ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(name => a[name] !== b[name]).sort();
}

export function changedFiles(root, base) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  // No rename inference: both old and new paths must participate. Include staged, unstaged and untracked.
  return [...new Set([
    ...git(['diff', '--name-only', '--no-renames', '-z', ...(base ? [base] : ['HEAD']), '--']),
    ...git(['ls-files', '--others', '--exclude-standard', '-z']),
  ])];
}

export function main(args, cwd = root) {
  let base;
  let list = false;
  let concurrency = '1';
  let changedPlugins;
  let shard;
  const explicit = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--list') list = true;
    else if (args[i] === '--base' && args[i + 1] && !args[i + 1].startsWith('-')) base = args[++i];
    // CI runs the selection in parallel on a dedicated runner; local gates keep the serial default.
    else if (args[i] === '--concurrency' && /^(?:[1-9]|1[0-6])$/.test(args[i + 1] ?? '')) concurrency = args[++i];
    // CI splits the selection (targeted or full fallback) across parallel runners.
    else if (args[i] === '--shard' && /^([1-9])\/([1-9])$/.test(args[i + 1] ?? '') && Number(args[i + 1][0]) <= Number(args[i + 1][2])) shard = args[++i];
    // Plugins CI: the plugin source files changed by the pushed revision (comma separated).
    else if (args[i] === '--changed-plugins' && args[i + 1] !== undefined && /^[\w.,-]*$/.test(args[i + 1])) changedPlugins = args[++i].split(',').filter(Boolean);
    else if (args[i].startsWith('-')) throw Error(`Unknown or incomplete option: ${args[i]}`);
    else explicit.push(posix(args[i]).replace(/^\.\//, ''));
  }
  if (base && explicit.length) throw Error('Use --base OR explicit repository-relative files');
  if (changedPlugins && (base || explicit.length)) throw Error('Use --changed-plugins alone');
  // Generated plugin sources are part of the import graph: materialize before selecting,
  // but only when actually running tests (--list stays read-only).
  if (!list) {
    const prepare = spawnSync(process.execPath, ['scripts/materialize-plugins.mjs'], { cwd, stdio: 'inherit' });
    if (prepare.error) throw prepare.error;
    if (prepare.status !== 0) return prepare.status ?? 1;
  }
  const lockDiff = file => {
    try {
      const show = ref => JSON.parse(execFileSync('git', ['show', `${ref}:${file}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      const after = JSON.parse(readFileSync(path.join(cwd, file), 'utf8'));
      return lockedPluginChanges(show(base ?? 'HEAD'), after);
    } catch { return undefined; }
  };
  const result = changedPlugins
    ? (changedPlugins.length ? selectTests(cwd, ['plugins.lock.json'], { lockDiff: () => changedPlugins }) : { mode: 'none', reason: 'No changed plugin sources', tests: [] })
    : selectTests(cwd, explicit.length ? explicit : changedFiles(cwd, base), { lockDiff });
  console.log(JSON.stringify(result, null, 2));
  if (list || result.mode === 'none') return 0;
  // A targeted invocation can itself run inside a full test gate. Do not multiply
  // that gate's process/thread fan-out: tsx also starts an esbuild service.
  // Keep every selected test and its process isolation, but execute files serially
  // with small Node/libuv/esbuild pools (not larger host resource limits).
  // A hung test fails by name after TEST_TIMEOUT_MS instead of stalling the whole job until
  // the container deadline; tests with their own `timeout` option keep that value. Force-exit
  // ends the file once its tests settled, so a leaked handle (timer, socket) cannot keep it alive.
  const run = spawnSync(process.execPath, ['--v8-pool-size=1', '--import', 'tsx', '--test', `--test-timeout=${TEST_TIMEOUT_MS}`, '--test-force-exit', `--test-concurrency=${concurrency}`, ...(shard ? [`--test-shard=${shard}`] : []), ...result.tests], {
    // Targeted validation is part of the default class: heavy() tests stay skipped
    // even if the caller's environment carries HAYATE_TEST_CLASS (npm run test:heavy).
    cwd, stdio: 'inherit', env: { ...process.env, HAYATE_TEST_CLASS: '', UV_THREADPOOL_SIZE: '1', GOMAXPROCS: '1' },
  });
  if (run.error) throw run.error;
  return run.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
