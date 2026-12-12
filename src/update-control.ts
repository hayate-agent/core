/** Local operator control of the native update owner: `hayate-agent update status|check|install`.
 * The launcher (the only owner of git/npm/selection) listens on a private Unix socket inside the
 * owner-only software-updates directory; access to it is equivalent to access to the agent home.
 * One JSON request line, one JSON response line. */
import { createServer, createConnection, type Server } from "node:net";
import { chmod, lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { SoftwareUpdateAction, SoftwareUpdateStatus } from "./software-updates.js";

export const UPDATE_CONTROL_ACTIONS = ["status", "check", "install"] as const;
export type UpdateControlAction = typeof UPDATE_CONTROL_ACTIONS[number];
const MAX_REQUEST_BYTES = 256;
const REPLY_TIMEOUT_MS = 10000;

export function updateControlPath(home: string): string { return path.join(home, "software-updates", "control.sock"); }

export async function listenUpdateControl(home: string, handle: (action: SoftwareUpdateAction) => Promise<SoftwareUpdateStatus>): Promise<Server> {
  const socketPath = updateControlPath(home);
  // The caller holds the exclusive owner lock, so an existing socket is a stale leftover.
  try { if ((await lstat(socketPath)).isSocket()) await rm(socketPath, { force: true }); } catch { /* absent */ }
  const connections = new Set<import("node:net").Socket>();
  const server = createServer(connection => {
    let data = "";
    connections.add(connection);
    // Absolute deadline: a slow or trickling client must never hold the owner's shutdown.
    const deadline = setTimeout(() => connection.destroy(), REPLY_TIMEOUT_MS); deadline.unref();
    connection.on("close", () => { clearTimeout(deadline); connections.delete(connection); });
    connection.setEncoding("utf8");
    const reply = (value: object) => { connection.end(JSON.stringify(value) + "\n"); };
    connection.on("error", () => {});
    connection.on("data", chunk => {
      data += chunk;
      if (data.length > MAX_REQUEST_BYTES) return void connection.destroy();
      const newline = data.indexOf("\n");
      if (newline < 0) return;
      let action: unknown;
      try { action = JSON.parse(data.slice(0, newline))?.action; } catch { /* invalid */ }
      if (!UPDATE_CONTROL_ACTIONS.includes(action as UpdateControlAction)) return void reply({ error: "Invalid update action" });
      handle(action as SoftwareUpdateAction).then(status => reply({ status }), (error: Error) => reply({ error: error.message }));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => { server.off("error", reject); resolve(); }); });
  server.on("error", () => {});
  server.unref();
  // close() destroys open control connections instead of waiting for them.
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => { for (const connection of connections) connection.destroy(); return close(callback); }) as typeof server.close;
  try { await chmod(socketPath, 0o600); }
  catch (error) { await closeUpdateControl(server, home); throw error; }
  return server;
}

export async function closeUpdateControl(server: Server | undefined, home: string): Promise<void> {
  if (!server) return;
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(updateControlPath(home), { force: true }).catch(() => {});
}

function request(socketPath: string, action: UpdateControlAction): Promise<SoftwareUpdateStatus> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let data = "", settled = false;
    const finish = (error?: Error, status?: SoftwareUpdateStatus) => {
      if (settled) return; settled = true; clearTimeout(timer); socket.destroy();
      error ? reject(error) : resolve(status!);
    };
    const timer = setTimeout(() => finish(Error("Update owner did not answer; inspect status before retrying")), REPLY_TIMEOUT_MS);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ action }) + "\n"));
    socket.on("error", (error: NodeJS.ErrnoException) => finish(Object.assign(Error(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "not-running" : "Update owner connection failed"), { code: error.code })));
    socket.on("data", chunk => { data += chunk; if (data.length > 1 << 20) finish(Error("Oversized update owner reply")); });
    socket.on("end", () => {
      try {
        const value = JSON.parse(data) as { status?: SoftwareUpdateStatus; error?: string };
        value.status ? finish(undefined, value.status) : finish(Error(value.error ?? "Update owner refused the request"));
      } catch { finish(Error("Invalid update owner reply")); }
    });
  });
}

export function formatUpdateStatus(status: SoftwareUpdateStatus, source: "live" | "retained"): string {
  const revisions = (value?: { plan?: { revisions?: Record<string, string> } }) => value?.plan?.revisions
    ? Object.entries(value.plan.revisions).map(([name, sha]) => `${name} ${sha.slice(0, 12)}`).join(", ") : undefined;
  const lines = [`Phase: ${status.phase}${source === "retained" ? " (agent not running; last retained state)" : ""}`, `Detail: ${status.detail}`];
  const active = revisions(status.selection), pending = revisions(status.pendingSelection), available = revisions(status);
  if (active) lines.push(`Active: ${active}`);
  if (pending) lines.push(`Prepared: ${pending}${status.pendingSelection?.installation ? ` (${status.pendingSelection.installation})` : ""}`);
  else if (available && available !== active) lines.push(`Available: ${available}`);
  lines.push(`Updated: ${new Date(status.updatedAt).toISOString()}`);
  return lines.join("\n");
}

export const UPDATE_USAGE = "Usage: update status|check|install [--home <dir>] [--json]";

/** CLI entry. status works offline from the retained journal; check/install need the running owner. */
export async function updateCommandLine(args: string[], home: string): Promise<{ output: string; code: number }> {
  const json = args.includes("--json"), rest = args.filter(arg => arg !== "--json");
  const action = rest[0] as UpdateControlAction;
  if (rest.length !== 1 || !UPDATE_CONTROL_ACTIONS.includes(action)) return { output: UPDATE_USAGE, code: 2 };
  const show = (status: SoftwareUpdateStatus, source: "live" | "retained") => json ? JSON.stringify({ source, status }, null, 2) : formatUpdateStatus(status, source);
  try {
    return { output: show(await request(updateControlPath(home), action), "live"), code: 0 };
  } catch (error) {
    if ((error as Error).message !== "not-running") return { output: `Update ${action} failed: ${(error as Error).message}`, code: 1 };
    if (action !== "status") return { output: `Hayate Agent is not running for ${home}; start it to ${action} updates.`, code: 1 };
    try {
      const retained = JSON.parse(await readFile(path.join(home, "software-updates", "status.json"), "utf8")) as SoftwareUpdateStatus;
      return { output: show(retained, "retained"), code: 0 };
    } catch { return { output: `Hayate Agent is not running for ${home} and no update state is retained.`, code: 1 }; }
  }
}
