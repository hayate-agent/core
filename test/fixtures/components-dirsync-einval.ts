// Child process: the sudo directory (transaction storage) does not support fsync (EINVAL).
import { syncBuiltinESMExports } from "node:module";
import fsp from "node:fs/promises";
import { lstatSync } from "node:fs";
const open = fsp.open;
fsp.open = (async (file: string, ...rest: unknown[]) => {
  const handle = await (open as (...a: unknown[]) => Promise<import("node:fs/promises").FileHandle>)(file, ...rest);
  if (typeof file === "string" && file.endsWith("/sudo") && lstatSync(file).isDirectory()) {
    handle.sync = async () => { throw Object.assign(Error("EINVAL: directory fsync unsupported"), { code: "EINVAL" }); };
  }
  return handle;
}) as typeof fsp.open;
syncBuiltinESMExports();
const { readFileSync } = await import("node:fs");
const { Components } = await import("../../src/components.js");
const { ConfigOverlays } = await import("../../src/config-overlays.js");
const [home, archivePath] = process.argv.slice(2);
const body = readFileSync(archivePath!);
const overlays = new ConfigOverlays(home!, () => ({}));
const components = new Components(home!, () => ({}), { overlays, log: () => {},
  fetch: (async () => new Response(body)) as typeof fetch });
try { await components.install("agent-link", { release: "overlay-v0.4.15", by: "op" }); console.log("RESULT installed"); }
catch (error) { console.log(`RESULT refused ${(error as Error).message}`); }
console.log(`STATUS ${(await components.status()).length}`);
