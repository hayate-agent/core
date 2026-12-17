import { open } from "node:fs/promises";
import { dirname } from 'node:path';
import { constants } from "node:fs";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdirDurable, writeFileDurableExclusive } from "../durable.js";

/** PI deliberately defers its first JSONL write until a user/assistant message.
 * A handover is a custom_message and therefore can otherwise exist ONLY in RAM,
 * even after the Dispatcher publishes the replacement worker session identity.
 * Publish the exact public SDK snapshot, then re-open it via the PUBLIC SDK API
 * to synchronize its first-write state. Never fake a user/assistant message,
 * change private SDK fields, replace another file, or count a seed as work. */
export async function checkpointNativeSession(manager: SessionManager): Promise<void> {
  const file = manager.getSessionFile?.();
  if (!file) return; // In-memory external providers use their awaited checkpoint.
  const snapshot = () => [manager.getHeader(), ...manager.getEntries()].filter(Boolean).map(entry => JSON.stringify(entry)).join("\n") + "\n";
  const text = snapshot(), leaf = manager.getLeafId();
  const unchanged = () => {
    if (manager.getSessionFile() !== file || manager.getLeafId() !== leaf || snapshot() !== text) throw Error("Native session changed during recovery checkpoint");
  };
  // Warm Pi sessions already have a JSONL. Don't write and fsync a full
  // temporary copy just to discover EEXIST. Verify and sync either path below.
  const openSnapshot = () => open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  const handle = await openSnapshot().catch(async error => {
    if (error.code !== "ENOENT") throw error;
    await mkdirDurable(dirname(file));
    unchanged();
    try { await writeFileDurableExclusive(file, text, unchanged); }
    catch (conflict) { if ((conflict as NodeJS.ErrnoException).code !== "EEXIST") throw conflict; }
    return openSnapshot();
  });
  try {
    if (!(await handle.stat()).isFile() || await handle.readFile("utf8") !== text) throw Error("Native recovery checkpoint conflicts with retained session file");
    await handle.sync();
  } finally { await handle.close(); }
  unchanged();
  manager.setSessionFile(file);
  if (manager.getLeafId() !== leaf) throw Error("Native recovery checkpoint branch changed");
}
