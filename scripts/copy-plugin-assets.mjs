import { readdir, mkdir, copyFile, rm, cp, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'src/builtin-plugins'), dest = path.join(root, 'dist/builtin-plugins');
await mkdir(dest, {recursive:true});
const names = new Set(await readdir(source));
// A downgrade/rematerialization must not accidentally retain an unpublished or
// previously enabled backend in dist. Remove only plugin-owned generated assets.
for (const name of await readdir(dest)) {
  if (name.endsWith('.py') && !names.has(name) || name.startsWith('session-query-plugin.') && !names.has('session-query-plugin.ts')) await rm(path.join(dest,name),{force:true});
}
for (const name of names) if (/^[a-z][a-z0-9-]*\.py$/.test(name)) await copyFile(path.join(source,name),path.join(dest,name));
const assets = path.join(dest, 'locked-assets');
await rm(assets, { recursive: true, force: true });
const verifiedAssets = path.join(source, 'locked-assets');
if (await stat(verifiedAssets).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
  await cp(verifiedAssets, assets, { recursive: true });
}
