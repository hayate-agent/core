import path from "node:path";
import { fileURLToPath } from "node:url";

const workItems = fileURLToPath(new URL("./builtin-plugins/locked-assets/work-items/index.mjs", import.meta.url));

/** Defaults follow configured plugins (credentials) and precede installed connectors. */
export function defaultPluginFiles(configured: readonly string[], enabled = true): string[] {
  // Preserve an existing explicit Work Items installation rather than loading it twice.
  const explicit = configured.some(file => path.normalize(file).split(path.sep).slice(-2).join("/") === "work-items/index.mjs");
  return enabled && !explicit ? [workItems] : [];
}
