import { constants } from "node:fs";
import { mkdir, open, opendir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { writeFileDurableExclusive } from "./durable.js";

/** Installation assertion, never a tool argument or a transcript-derived identity. */
export interface SingleOperatorHistory { operator: string; migrateLegacy?: boolean; legacyConversationKeys?: string[] }
export interface HistoryOperator { agent: string; operator: string }
const operatorFile = ".hayate-history-operator.json";
export const historyDirectoryKey = (key: string) => key.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "default";

export function validateSingleOperatorHistory(value: unknown): asserts value is SingleOperatorHistory | undefined {
  if (value === undefined) return;
  const row = value as SingleOperatorHistory;
  if (!row || typeof row !== "object" || Array.isArray(row) ||
      Object.keys(row).some(key => !["operator", "migrateLegacy", "legacyConversationKeys"].includes(key)) ||
      typeof row.operator !== "string" || !row.operator.trim() || row.operator.length > 256 ||
      (row.migrateLegacy !== undefined && typeof row.migrateLegacy !== "boolean") ||
      (row.legacyConversationKeys !== undefined && (!Array.isArray(row.legacyConversationKeys) || row.legacyConversationKeys.length > 10000 ||
        row.legacyConversationKeys.some(key => typeof key !== "string" || !key || key.length > 1000)))) throw Error("Invalid singleOperatorHistory policy");
}

/** Bounded, no-follow metadata reads. The store is trusted same-UID host storage. */
export async function readHistoryMetadata(file: string): Promise<any> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4096) throw Error("Invalid history provenance file");
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 4096) throw Error("Invalid history provenance file");
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally { await handle.close(); }
}
async function absentMetadata(file: string): Promise<any | undefined> {
  try { return await readHistoryMetadata(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
export function matchesHistoryOperator(row: any, identity: HistoryOperator, directory: string): boolean {
  return row?.version === 1 && row.agent === identity.agent && row.operator === identity.operator && row.directory === directory;
}
async function bindOperator(dir: string, identity: HistoryOperator, basis: "new-store" | "explicit-single-operator-migration"): Promise<void> {
  const file = path.join(dir, operatorFile), directory = path.basename(dir);
  try { await writeFileDurableExclusive(file, JSON.stringify({ version: 1, ...identity, directory, basis, recordedAt: new Date().toISOString() })); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!matchesHistoryOperator(await readHistoryMetadata(file), identity, directory)) throw Error("History operator identity conflict");
}

/** Reserve before ANY native writer, including pre-admission worker preparation. */
export async function reserveHistoryDirectory(root: string, key: string, identity?: HistoryOperator): Promise<string> {
  const directory = historyDirectoryKey(key);
  if ([".", ".."].includes(directory)) throw Error("Unsafe history directory key");
  const dir = path.join(root, directory);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await realpath(dir) !== path.join(await realpath(root), directory)) throw Error("Unsafe history directory");
  const ownerFile = path.join(dir, ".hayate-history-owner.json");
  const before = await readdir(dir);
  // Atomic link publishes only a fully written owner. Staging files may belong to
  // another concurrent reservation, so they cannot make a new store look legacy.
  const hasHistory = before.some(name => name.endsWith(".jsonl"));
  if (!hasHistory) {
    try { await writeFileDurableExclusive(ownerFile, JSON.stringify({ version: 1, key })); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const owner = await absentMetadata(ownerFile);
  if (owner !== undefined && (owner.version !== 1 || owner.key !== key)) throw Error("Native session directory belongs to another conversation");
  const operator = await absentMetadata(path.join(dir, operatorFile));
  if (operator !== undefined && (!identity || !matchesHistoryOperator(operator, identity, directory))) throw Error("History operator identity conflict");
  if (identity && hasHistory && !operator) throw Error("Legacy history operator not proven; explicit migration required");
  if (identity && hasHistory && !owner) throw Error("Legacy conversation owner not proven; explicit conversation reconciliation required");
  if (identity && !hasHistory && !operator) await bindOperator(dir, identity, "new-store");
  // Legacy history is not relabelled by an ordinary writer. Startup migration is
  // an explicit installation assertion and preserves any conflicting metadata.
  return dir;
}

/** Explicit one-time adoption of an operator-confirmed single-operator store.
 * No transcript parsing, reverse safeKey guessing, symlink following or overwrites.
 * Per-directory records survive restart and remain independent of model history.
 */
export async function migrateSingleOperatorHistory(root: string, identity: HistoryOperator, conversationKeys: readonly string[] = []): Promise<{ adopted: number; conflicts: number }> {
  const owners = new Map<string, string>();
  for (const key of conversationKeys) {
    const directory = historyDirectoryKey(key);
    if ([".", ".."].includes(directory) || owners.has(directory) && owners.get(directory) !== key) throw Error("Ambiguous legacy conversation reconciliation");
    owners.set(directory, key);
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const handle = await opendir(root);
  let adopted = 0, conflicts = 0, count = 0;
  for await (const entry of handle) {
    if (++count > 10000) throw Error("History migration directory limit exceeded");
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-zA-Z0-9._-]{1,120}$/.test(entry.name) || [".", ".."].includes(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (await realpath(dir) !== path.join(await realpath(root), entry.name)) throw Error("Unsafe migration directory");
    const reconciledKey = owners.get(entry.name);
    if (reconciledKey) {
      const file = path.join(dir, ".hayate-history-owner.json");
      const owner = await absentMetadata(file);
      if (owner && (owner.version !== 1 || owner.key !== reconciledKey)) { conflicts++; continue; }
      if (!owner) {
        try { await writeFileDurableExclusive(file, JSON.stringify({ version: 1, key: reconciledKey, basis: "explicit-conversation-reconciliation" })); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        const published = await readHistoryMetadata(file);
        if (published.version !== 1 || published.key !== reconciledKey) { conflicts++; continue; }
      }
    }
    const prior = await absentMetadata(path.join(dir, operatorFile));
    if (prior) { if (!matchesHistoryOperator(prior, identity, entry.name)) conflicts++; continue; }
    await bindOperator(dir, identity, "explicit-single-operator-migration"); adopted++;
  }
  return { adopted, conflicts };
}
