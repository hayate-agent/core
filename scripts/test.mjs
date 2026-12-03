import { chownSync, mkdtempSync, realpathSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Canonical, short paths avoid macOS /var symlinks and Unix socket path limits.
const temporary = mkdtempSync(path.join(realpathSync(process.platform === 'darwin' ? '/tmp' : os.tmpdir()), 'hy-'));
try {
  // macOS /private/tmp inherits wheel (gid 0), which need not be a group of
  // the test user. Set only our newly created private root to the user's group:
  // fsGroup fixtures must exercise real authorized groups and setgid bits.
  if (process.platform === 'darwin') chownSync(temporary, process.getuid(), process.getgid());
  const tests = readdirSync('test').filter(name => name.endsWith('.test.ts')).sort().map(name => `test/${name}`);
  const concurrency = process.env.HAYATE_TEST_CONCURRENCY;
  if (concurrency !== undefined && !/^(?:[1-9]|[1-5][0-9]|6[0-4])$/.test(concurrency)) throw Error('Invalid HAYATE_TEST_CONCURRENCY');
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...(concurrency ? [`--test-concurrency=${concurrency}`] : []), ...tests], {
    stdio: 'inherit', env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
