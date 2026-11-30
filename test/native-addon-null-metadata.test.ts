import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { restoreVerifiedMatrixAddon } from "../src/native-addon-cache.js";
const supported = process.platform === "linux" && process.arch === "x64" && !!(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
const relative = "node_modules/@matrix-org/matrix-sdk-crypto-nodejs";
for (const [label, raw] of [["null", "null"], ["malformed", "{"], ["array", "[]"], ["empty object", "{}"], ["wrong version", '{"version":"99.0.0"}']] as const) {
  test(`optional native cache ignores ${label} target package metadata`, { skip: !supported }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "native-metadata-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = path.join(root, relative);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "package.json"), raw);
    await writeFile(path.join(dir, "matrix-sdk-crypto.linux-x64-gnu.node"), "untouched");
    assert.equal(await restoreVerifiedMatrixAddon(root, []), false);
    assert.equal(await readFile(path.join(dir, "package.json"), "utf8"), raw);
    assert.equal(await readFile(path.join(dir, "matrix-sdk-crypto.linux-x64-gnu.node"), "utf8"), "untouched");
  });
}
