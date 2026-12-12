import { readLedgerDocument } from "./ledger-storage.js";
import { SessionLock } from "./session-lock.js";
import { TaskBookStorage } from "./task-book-storage.js";
import path from "node:path";

/** Offline reclamation. Stop the agent and all diagnostic readers first. The
 * exact normal home lock prevents concurrent production owners from starting. */
export async function reclaimTaskBookOffline(home: string): Promise<number> {
  const lock = await SessionLock.acquire(path.join(home, "local-sessions", "home.lock"));
  try {
    const ledger = path.join(home, "executions.json");
    const ref = (await readLedgerDocument(ledger, { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 }))?.taskBookRef as { version: 1; root: string } | undefined;
    if (!ref) return 0;
    const storage = new TaskBookStorage(ledger);
    await storage.hydrate(ref);
    return await storage.collectOffline(ref);
  } finally { await lock.release(); }
}
