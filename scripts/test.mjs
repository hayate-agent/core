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
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...(plan.concurrency ? [`--test-concurrency=${plan.concurrency}`] : []), ...plan.files], {
      stdio: 'inherit', env: { ...process.env, ...plan.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
