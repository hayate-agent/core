import { chownSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Default: the complete regular suite. Tests marked with heavy() from test/heavy.ts
// (real CLI/SDK processes, multi-process restarts, bulk volumes) are skipped here and
// run only via `--heavy` (npm run test:heavy): just the files containing them,
// serially, so they never saturate a developer machine or a shared CI runner.
export function heavyFiles(files, read = file => readFileSync(file, 'utf8')) {
  return files.filter(file => /import \{ heavy \} from ["']\.\/heavy\.js["']/.test(read(file)));
}

export function testPlan(argv, env, files, read) {
  const heavyMode = argv.includes('--heavy');
  const concurrency = env.HAYATE_TEST_CONCURRENCY;
  if (concurrency !== undefined && !/^(?:[1-9]|[1-5][0-9]|6[0-4])$/.test(concurrency)) throw Error('Invalid HAYATE_TEST_CONCURRENCY');
  if (heavyMode) return { files: heavyFiles(files, read), concurrency: '1', env: { HAYATE_TEST_CLASS: 'heavy' } };
  // The default run never inherits the heavy class from the caller's environment.
  return { files, concurrency, env: { HAYATE_TEST_CLASS: '' } };
}

// Session-query integration exercises the real isolated Python worker. macOS can
// put its older system Python before an already installed supported interpreter.
// Select a compatible interpreter for this test process only; never install one,
// modify user configuration, or skip the SQL/sandbox assertions.
export function pythonTestEnv(env, platform = process.platform, probe = candidatePath => {
  const result = spawnSync('python3', ['-I', '-B', '-c',
    'import sqlite3; assert hasattr(sqlite3.Connection, "setlimit"); db=sqlite3.connect(":memory:"); db.execute("CREATE VIRTUAL TABLE probe USING fts5(text)")'],
  { env: { ...env, PATH: candidatePath }, stdio: 'ignore' });
  return result.status === 0;
}) {
  const current = env.PATH ?? '/usr/bin:/bin';
  if (probe(current)) return env;
  if (platform === 'darwin') {
    for (const directory of ['/opt/homebrew/bin', '/usr/local/bin']) {
      const candidate = `${directory}${path.delimiter}${current}`;
      if (probe(candidate)) return { ...env, PATH: candidate };
    }
  }
  throw Error('Tests require Python 3.11+ with SQLite setlimit and FTS5. Put a supported python3 on PATH; no tests were skipped.');
}

// fileURLToPath, not URL.pathname: a percent-encoded checkout path (spaces etc.) must
// still run the suite instead of exiting green without executing any test.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Canonical, short paths avoid macOS /var symlinks and Unix socket path limits.
  const temporary = mkdtempSync(path.join(realpathSync(process.platform === 'darwin' ? '/tmp' : os.tmpdir()), 'hy-'));
  try {
    // macOS /private/tmp inherits wheel (gid 0), which need not be a group of
    // the test user. Set only our newly created private root to the user's group:
    // fsGroup fixtures must exercise real authorized groups and setgid bits.
    if (process.platform === 'darwin') chownSync(temporary, process.getuid(), process.getgid());
    const all = readdirSync('test').filter(name => name.endsWith('.test.ts')).sort().map(name => `test/${name}`);
    const plan = testPlan(process.argv.slice(2), process.env, all);
    if (!plan.files.length) throw Error('No test files selected');
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', '--test-reporter-destination=node_modules/.hayate-validation.tap', ...(plan.concurrency ? [`--test-concurrency=${plan.concurrency}`] : []), ...plan.files], {
      stdio: 'inherit', // Never load the developer's own Pi extensions: their timers outlive a test's session and fail it.
      env: { ...pythonTestEnv(process.env), ...plan.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary, PI_CODING_AGENT_DIR: path.join(temporary, 'pi-agent') },
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
