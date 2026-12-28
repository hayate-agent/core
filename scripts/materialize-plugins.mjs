import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Explicit local development lock is allowed only together with local sources.
// Production builds continue to use the checked-in immutable revision/hash lock.
const vendored = path.join(root, 'vendor/plugins');
const localSource = process.argv[2] || process.env.HAYATE_PLUGIN_SOURCE || (existsSync(vendored) ? vendored : undefined);
const localLock = process.argv[3];
// Public snapshot includes the exact locked plugin sources for offline builds.
const sources = process.argv[2] || path.join(root, 'vendor/plugins');
if (localLock && !localSource) throw Error('Local plugin lock requires local sources');
const lock = JSON.parse(await readFile(localLock ? path.resolve(localLock) : path.join(root, 'plugins.lock.json'), 'utf8'));
// Runtime packages are pinned separately from the automated flat-source lock refresh.
const assetPin = JSON.parse(await readFile(path.join(root, 'plugin-assets.lock.json'), 'utf8'));
for (const pin of [lock, assetPin]) {
  if (pin.schema !== 1 || !/^[a-f0-9]{40}$/.test(pin.revision) || !['https://git.vanillacore.net/harness/plugins', 'https://github.com/hayate-agent/plugins'].includes(pin.repository)) throw Error('Invalid plugin lock');
}
const output = path.join(root, 'src/builtin-plugins');
const files = [];
for (const [name, digest, asset] of [...Object.entries(lock.files).map(pair => [...pair, false]), ...Object.entries(assetPin.assets ?? {}).map(pair => [...pair, true])]) {
  const valid = asset ? /^(?:[a-z][a-z0-9-]*\/)+[a-z][a-z0-9-]*\.mjs$/ : /^[a-z][a-z0-9-]*\.(?:ts|py)$/;
  if (!valid.test(name) || !/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid locked plugin');
  const relative = asset ? name : `src/${name}`;
  const pin = asset ? assetPin : lock;
  const source = !asset && localSource
    ? await readFile(path.join(path.resolve(localSource), relative), 'utf8')
    : await (async () => {
      // Reuse an already materialized asset only when its bytes match the immutable lock.
      // A clean checkout still downloads and verifies every asset.
      if (asset && localSource) {
        const cached = await readFile(path.join(output, 'locked-assets', name), 'utf8').catch(() => undefined);
        if (cached !== undefined && createHash('sha256').update(cached).digest('hex') === digest) return cached;
      }
      const url = pin.repository === 'https://github.com/hayate-agent/plugins'
        ? `https://raw.githubusercontent.com/hayate-agent/plugins/${pin.revision}/${relative}`
        : `${pin.repository}/raw/commit/${pin.revision}/${relative}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw Error(`Plugin download failed: ${response.status}`);
      return response.text();
    })();
  if (createHash('sha256').update(source).digest('hex') !== digest) throw Error(`Plugin digest mismatch: ${name}`);
  files.push([asset ? `locked-assets/${name}` : name, asset || name.endsWith('.py') ? source : source.replace(/(from\s+|import\()(["'])\.\/([^"']+)\2/g, (match, prefix, quote, specifier) => {
    const peer = specifier.replace(/\.js$/, '.ts');
    return `${prefix}${quote}${Object.hasOwn(lock.files, peer) ? './' : '../'}${specifier}${quote}`;
  })]);
}
// Verify every source before replacing generated output. Never run downloaded code.
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const [name, source] of files) {
  const file = path.join(output, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, name.endsWith('.mjs') ? source : (name.endsWith('.py') ? '# ' : '// ') + 'Generated from harness/plugins; edit the source repository.\n' + source);
}
