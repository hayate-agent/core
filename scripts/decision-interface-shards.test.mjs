import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const workflow = readFileSync(new URL('../.forgejo/workflows/decision-interface.yml', import.meta.url), 'utf8');

test('Node shards partition the same file arguments and preserve failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-shards-'));
  try {
    // Mirror the workflow's shell glob, retaining its exact file names and order.
    const sourceFiles = readdirSync(new URL('../test/', import.meta.url))
      .filter((name) => !name.startsWith('.') && name.endsWith('.test.ts')).sort();
    assert.ok(sourceFiles.length >= 2);
    const files = sourceFiles.map((name, i) => {
      const file = join(dir, name);
      writeFileSync(file, `import { test } from 'node:test';\ntest('fixture-${i}', () => { ${i === 3 ? "throw new Error('expected failure')" : ''} });\n`);
      return file;
    });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = (shard) => spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...(shard ? [`--test-shard=${shard}/2`] : []), ...files], { encoding: 'utf8', env });
    const parts = [run(1), run(2)];
    const names = (result) => [...new Set([...result.stdout.matchAll(/^[✔✖] (fixture-\d+)/gm)].map((m) => m[1]))];
    assert.deepEqual(parts.map((p) => p.status).sort(), [0, 1]);
    const all = files.map((_, i) => `fixture-${i}`).sort();
    const combined = parts.flatMap(names).sort();
    assert.equal(new Set(combined).size, files.length);
    assert.deepEqual(combined, all);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workflow runs both shards and aggregate rejects non-success', () => {
  assert.match(workflow, /fail-fast: false\s+matrix:\s+shard: \[1, 2\]/);
  // Nightly/on demand: every regular test file in two shards.
  assert.match(workflow, /node --import tsx --test --test-timeout=480000 --test-force-exit --test-concurrency=4 --test-shard=\$SHARD\/2 test\/\*\.test\.ts/);
  assert.match(workflow, /schedule:\s+- cron: '[^']+'\s+workflow_dispatch:/);
  // Pull requests: only causally selected tests against the merge base, split across both shards.
  assert.match(workflow, /on:\s+pull_request:\n/);
  assert.match(workflow, /if test -n "\$CHECK_BASE"; then\s+#[^\n]*\n\s+node scripts\/test-targeted\.mjs --base "\$CHECK_BASE" --concurrency 4 --shard \$SHARD\/2\n/);
  assert.doesNotMatch(workflow, /test "\$SHARD" = 1 \|\| exit 0/);
  assert.match(workflow, /full-validation:\s+if: \$\{\{ always\(\) \}\}\s+needs: \[validation-shards\]/);
  assert.match(workflow, /SHARDS_RESULT: \$\{\{ needs\.validation-shards\.result \}\}\s+run: test "\$SHARDS_RESULT" = success/);
  for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
    const check = spawnSync('sh', ['-c', 'test "$SHARDS_RESULT" = success'], { env: { ...process.env, SHARDS_RESULT: result } });
    assert.equal(check.status, result === 'success' ? 0 : 1, result);
  }
});
