import { opendir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { readHistoryMetadata } from "./history-ownership.js";
import type { PersistedState } from "./state.js";

/** Host ledgers provide original conversation keys, not operator authority.
 * Call only under the installation's explicit single-operator migration policy.
 * Unknown directories still get no inferred conversation owner.
 */
export async function legacyHistoryConversationKeys(home: string, saved: PersistedState | undefined,
  executionKeys: readonly string[], explicit: readonly string[] = []): Promise<string[]> {
  const keys = new Set([...explicit, ...executionKeys,
    ...(saved?.sessions ?? []).map(row => row.key),
    ...(saved?.pending ?? []).map(row => row.sessionKey),
    ...(saved?.subagents ?? []).flatMap(row => [row.sessionKey, row.parent])]);
  let directory;
  try { directory = await opendir(path.join(home, "local-sessions")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (directory) {
    let count = 0;
    for await (const entry of directory) {
      if (++count > 10000) throw Error("Local conversation catalog limit exceeded");
      if (!entry.isFile() || !entry.name.startsWith("local-") || !entry.name.endsWith(".json")) continue;
      const row = await readHistoryMetadata(path.join(home, "local-sessions", entry.name));
      if (typeof row.workspace !== "string" || !path.isAbsolute(row.workspace) ||
          typeof row.id !== "string" || !/^[0-9a-f-]{36}$/.test(row.id)) throw Error("Invalid local conversation provenance");
      const key = `local-${createHash("sha256").update(row.workspace).digest("hex").slice(0, 24)}-${row.id}`;
      if (row.key !== key || entry.name !== `${key}.json`) throw Error("Invalid local conversation provenance");
      keys.add(key);
    }
  }
  for (const key of keys) if (typeof key !== "string" || !key || key.length > 1000) throw Error("Invalid host conversation key");
  return [...keys];
}
