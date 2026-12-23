import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { ProjectTrustStore, type McpServerConfig, type McpServerEntry } from "@earendil-works/pi-coding-agent";
import { message, type MessageKey } from "./language.js";
import { writeFileDurable } from "./durable.js";
import type { PluginUI } from "./plugins.js";
import { piMcpManagementAdapter, type McpConnection, type McpCredentials, type McpManagementAdapter } from "./runtime/pi-mcp-management.js";

/** A tool of a configured MCP server, as offered to generated dashboards (docs/DASHBOARD-TOOLS.md in the WebUI). */
export interface DashboardTool { name: string; kind: "read" | "write"; description?: string }
export interface DashboardToolHost {
  list(): Promise<DashboardTool[]>;
  /** `readOnly: true` runs the tool only if the server declares it read-only AT THIS MOMENT; otherwise it is refused. */
  call(name: string, args: Record<string, unknown>, options?: { readOnly?: boolean; signal?: AbortSignal }): Promise<unknown>;
}
/**
 * The name a dashboard uses for one tool of one server. It is a pure function of the exact (server, tool) pair, so it
 * never changes when other tools appear, hide or collide, and two different pairs never share a name:
 *  - `mcp__<server>__<tool>` only when both parts are plain words (letters, digits, single underscores inside), so
 *    the first `__` after the prefix is the one and only separator;
 *  - otherwise `mcph_<hash of the exact pair>_<readable part>`. That form never starts with `mcp__`, so it cannot
 *    equal a plain name either.
 */
export function dashboardToolName(server: string, tool: string): string {
  const word = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/;
  const plain = `mcp__${server}__${tool}`;
  if (word.test(server) && word.test(tool) && plain.length <= 80) return plain;
  const hash = createHash("sha256").update(`${server.length}:${server}\0${tool}`).digest("hex").slice(0, 16);
  return `mcph_${hash}_${`${server}_${tool}`.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 50)}`;
}
const DASHBOARD_MAX_RESULT = 180_000 /* stays below the 200 000 byte relay/ledger envelope */, DASHBOARD_IDLE_MS = 60_000;

export class McpUserError extends Error {
  constructor(public readonly key: MessageKey, locale = "en") { super(message(locale, key)); }
}

export interface McpOperator {
  /** Authenticated channel/sender/conversation tuple, never supplied by the model. */
  owner: string;
  cwd: string;
  /** Resolved by the command caller and captured for the operation. */
  language?: string;
  notify(text: string): void;
  ui?: PluginUI;
}
interface Login {
  id: string; name: string; owner: string; controller: AbortController;
  state: "starting" | "waiting" | "complete" | "failed" | "cancelled";
  finishRedirect?: (url: string | undefined) => void;
  connection?: McpConnection;
  finished: Promise<void>;
  fingerprint: string;
  authorizationUrl?: string;
}
function localizeError(error: unknown, locale: string): never {
  if (error instanceof McpUserError) throw new McpUserError(error.key, locale);
  throw error;
}

/** Quote-aware argument parsing, not shell evaluation or environment expansion. */
export function mcpArguments(text: string): string[] {
  const words: string[] = []; let word = "", quote = "", escaped = false, started = false;
  for (const char of text) {
    if (escaped) { word += char; escaped = false; started = true; }
    else if (char === "\\" && quote !== "'") { escaped = true; started = true; }
    else if (quote) { if (char === quote) quote = ""; else word += char; }
    else if (char === "'" || char === '"') { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) { words.push(word); word = ""; started = false; } }
    else { word += char; started = true; }
  }
  if (quote || escaped) throw new McpUserError("mcp.unclosedQuote");
  if (started) words.push(word);
  return words;
}

/** User-facing control plane. Secrets/configuration never pass through an LLM. */
export class McpManagement {
  private adapter?: McpManagementAdapter;
  private credentials?: McpCredentials;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly logins = new Map<string, Login>();
  private stopping = false;
  constructor(private readonly opts: {
    agentDir: string;
    enabled(): boolean;
    setEnabled(enabled: boolean): Promise<void>;
    changed(): Promise<void>;
    adapter?: McpManagementAdapter;
    providerToken?: (provider: string) => Promise<string | undefined>;
    loginTimeoutMs?: number;
  }) { this.adapter = opts.adapter; }

  private async sdk() {
    this.adapter ??= await piMcpManagementAdapter();
    this.credentials ??= this.adapter.credentials(this.opts.agentDir);
    return this.adapter;
  }
  private async entries(cwd: string) {
    const sdk = await this.sdk();
    const trusted = new ProjectTrustStore(this.opts.agentDir).get(cwd) === true;
    const loaded = sdk.load(this.opts.agentDir, cwd, trusted);
    if (loaded.errors.length) throw new McpUserError("mcp.configInvalid");
    return loaded.servers;
  }
  private async entry(name: string, cwd: string) {
    const entry = (await this.entries(cwd)).find(e => e.name === name);
    if (!entry) throw new McpUserError("mcp.notFound");
    return entry;
  }
  private async mutate(name: string, cwd: string, change: (old: unknown, sdk: McpManagementAdapter) => unknown, add = false) {
    const next = this.writes.catch(() => {}).then(async () => {
      const sdk = await this.sdk();
      if (typeof sdk.validate(name, { url: "https://example.invalid/mcp" }) === "string") throw new McpUserError("mcp.invalidName");
      const configured = await this.entries(cwd);
      const existing = configured.find(e => e.name === name);
      if (add && !existing && configured.some(e => e.name.replaceAll("-", "_") === name.replaceAll("-", "_"))) throw new McpUserError("mcp.collision");
      if (!existing && !add) throw new McpUserError("mcp.notFound");
      if (existing?.scope === "extension") throw new McpUserError("mcp.extension");
      const file = existing?.override ?? existing?.source ?? path.join(this.opts.agentDir, "mcp.json");
      let before: string | undefined;
      try { before = await readFile(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw Error("Cannot read MCP configuration"); }
      if (before && before.length > 1024 * 1024) throw Error("MCP configuration exceeds 1 MiB");
      let document: Record<string, unknown>;
      try { document = before ? JSON.parse(before) : {}; } catch { throw Error("MCP configuration is invalid"); }
      if (!document || Array.isArray(document) || typeof document !== "object") throw Error("MCP configuration must be an object");
      const servers = document.mcpServers ?? {};
      if (!servers || Array.isArray(servers) || typeof servers !== "object") throw Error("Invalid MCP server map");
      const value = change(Object.hasOwn(servers, name) ? (servers as Record<string, unknown>)[name] : undefined, sdk);
      const entries = Object.entries(servers).filter(([key]) => key !== name);
      if (value !== undefined) entries.push([name, value]);
      document.mcpServers = Object.fromEntries(entries);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      let current: string | undefined;
      try { current = await readFile(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw Error("Cannot recheck MCP configuration"); }
      if (current !== before) throw new McpUserError("mcp.concurrent");
      await writeFileDurable(file, JSON.stringify(document, null, 2) + "\n", 0o600);
      for (const flow of this.logins.values()) if (flow.name === name && ["starting", "waiting"].includes(flow.state)) this.abortLogin(flow);
      this.dropPool(name);
      await this.opts.changed();
    });
    this.writes = next;
    return next;
  }
  private async connection(entry: McpServerEntry, cwd: string) {
    const sdk = await this.sdk();
    return sdk.connect(entry, cwd, this.credentials!, this.opts.providerToken);
  }
  private async status(name: string | undefined, op: McpOperator, tools = false): Promise<string> {
    const entries = name ? [await this.entry(name, op.cwd)] : await this.entries(op.cwd);
    const locale = op.language ?? "en";
    const rows: string[] = [message(locale, "mcp.statusHeader", { state: message(locale, this.opts.enabled() ? "mcp.enabled" : "mcp.disabled") })];
    for (const entry of entries) {
      if (!this.opts.enabled() || entry.config.enabled === false) { rows.push(message(locale, "mcp.statusDisabled", { name: entry.name, exposure: entry.config.exposure ?? "codemode" })); continue; }
      const c = await this.connection(entry, op.cwd);
      try {
        try { await c.getClient(); } catch { /* State, never raw provider errors/credentials. */ }
        rows.push(message(locale, "mcp.statusRow", { name: entry.name, state: c.state, count: c.tools.length, exposure: entry.config.exposure ?? "codemode", scope: entry.scope ?? "configured" }));
        if (tools) rows.push(...c.tools.map(t => `  ${t.name}`));
      } finally { await c.close(); }
    }
    if (!entries.length) rows.push(message(locale, "mcp.noServers"));
    const flows = [...this.logins.values()].filter(f => f.owner === op.owner);
    rows.push(...flows.map(f => message(locale, "mcp.loginRow", { id: f.id, name: f.name, state: f.state })));
    return rows.join("\n");
  }
  /** Lists every configured server without connecting, so unreachable, disabled and not yet authorized servers show up too. */
  private async available(op: McpOperator): Promise<string> {
    const locale = op.language ?? "en";
    const entries = await this.entries(op.cwd);
    const globallyOn = this.opts.enabled();
    const isOn = (e: McpServerEntry) => globallyOn && e.config.enabled !== false;
    const rows = [message(locale, "mcp.availableHeader", { count: entries.length, enabled: entries.filter(isOn).length })];
    for (const e of entries) rows.push(message(locale, "mcp.availableRow", {
      name: e.name, state: message(locale, isOn(e) ? "mcp.enabled" : "mcp.disabled"),
      transport: "url" in e.config ? "http" : "stdio", exposure: e.config.exposure ?? "codemode", scope: e.scope ?? "configured" }));
    if (!entries.length) rows.push(message(locale, "mcp.noServers"));
    return rows.join("\n");
  }
  private abortLogin(flow: Login): void {
    flow.controller.abort();
    void flow.connection?.close().catch(() => {});
  }
  private async beginLogin(name: string, op: McpOperator): Promise<string> {
    const locale = op.language ?? "en"; // Immutable for the lifetime of this login.
    const entry = await this.entry(name, op.cwd);
    if (!this.opts.enabled() || entry.config.enabled === false) throw new McpUserError("mcp.enableFirst");
    const active = [...this.logins.values()].find(f => f.name === name && ["starting", "waiting"].includes(f.state));
    if (active) return active.owner === op.owner ? message(locale, "mcp.activeLogin", { id: active.id, state: active.state }) : message(locale, "mcp.loginInProgress");
    // Bounded metadata retention; never evict an active authorization.
    for (const [id, flow] of this.logins) if (!["starting", "waiting"].includes(flow.state)) this.logins.delete(id);
    if (this.logins.size >= 16) throw new McpUserError("mcp.tooMany");
    const flow: Login = { id: randomUUID(), name, owner: op.owner, controller: new AbortController(),
      state: "starting", finished: Promise.resolve(), fingerprint: JSON.stringify(entry) };
    this.logins.set(flow.id, flow);
    const timeout = setTimeout(() => this.abortLogin(flow), this.opts.loginTimeoutMs ?? 300000); timeout.unref();
    const notify = (text: string) => { try { op.notify(text); } catch { flow.controller.abort(); } };
    flow.finished = (async () => {
      const sdk = await this.sdk();
      const c = await this.connection(entry, op.cwd); flow.connection = c;
      try {
        if (flow.controller.signal.aborted) throw Error("Cancelled");
        try { await c.getClient(); } catch { /* Auth challenge is held by SDK. */ }
        if (flow.controller.signal.aborted) throw Error("Cancelled");
        if (!c.oauthUrl) throw Error("This server uses configured credentials rather than OAuth");
        if (c.state !== "connected") {
          if (c.state !== "needs-auth") throw Error("Server did not request OAuth");
          await sdk.login({ serverUrl: c.oauthUrl, store: this.credentials!.forServer(name, c.oauthUrl),
            settings: c.oauthSettings(), challenge: c.challenge, signal: flow.controller.signal,
            prompt: {
              showAuthorizationUrl: url => {
                flow.state = "waiting";
                flow.authorizationUrl = url.href;
                notify(message(locale, "mcp.authUrl", { name, url: url.href, id: flow.id }));
              },
              promptForRedirectUrl: signal => new Promise(resolve => {
                if (signal.aborted) { resolve(undefined); return; }
                const abort = () => { flow.finishRedirect = undefined; resolve(undefined); };
                signal.addEventListener("abort", abort, { once: true });
                flow.finishRedirect = url => { signal.removeEventListener("abort", abort); flow.finishRedirect = undefined; resolve(url); };
              }),
            } });
          if (flow.controller.signal.aborted || JSON.stringify(await this.entry(name, op.cwd)) !== flow.fingerprint) throw Error("Cancelled or changed server");
          await c.reconnect();
        }
        if (flow.controller.signal.aborted || this.stopping) throw Error("Cancelled");
        flow.state = "complete"; this.dropPool(name);
        await this.opts.changed();
        notify(message(locale, "mcp.authComplete", { name, count: c.tools.length, id: flow.id }));
      } catch {
        flow.state = flow.controller.signal.aborted ? "cancelled" : "failed";
        notify(message(locale, "mcp.authFailed", { name, state: message(locale, flow.state === "cancelled" ? "mcp.cancelled" : "mcp.failed"), id: flow.id }));
      } finally { clearTimeout(timeout); flow.finishRedirect?.(undefined); await c.close(); }
    })().catch(() => { clearTimeout(timeout); flow.state = flow.controller.signal.aborted ? "cancelled" : "failed"; notify(message(locale, "mcp.authFailedShort", { name, state: message(locale, flow.state === "cancelled" ? "mcp.cancelled" : "mcp.failed") })); });
    return message(locale, "mcp.loginStarted", { name, id: flow.id });
  }
  private async accountSetup(name: string, cwd: string, allowTicket = false): Promise<{ url: string }> {
    const { config } = await this.entry(name, cwd);
    if (!('url' in config) || typeof config.url !== 'string') throw new McpUserError('mcp.accountUnavailable');
    const resource = new URL(config.url);
    if (resource.protocol !== 'https:' && !(resource.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(resource.hostname))) {
      throw new McpUserError('mcp.accountUnavailable');
    }
    const expected = new URL('/hayate-oauth/account', resource.origin).href;
    try {
      const response = await fetch(new URL('/.well-known/oauth-authorization-server/hayate-oauth', resource.origin), {
        redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' },
      });
      if (!response.ok || !response.body) { await response.body?.cancel(); throw Error(); }
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if ((size += value.byteLength) > 16384) throw Error();
          chunks.push(value);
        }
      } finally { await reader.cancel(); }
      const metadata = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (metadata.hayate_account_setup_endpoint !== expected) throw Error();
      if (!allowTicket || metadata.hayate_account_setup_ticket_supported !== true) return { url: expected };
      // Match the exact configured issuer origin, not a server name or an untrusted discovery URL.
      const bindings = JSON.parse(process.env.HAYATE_MCP_ACCOUNT_SETUP_KEYS ?? '{}');
      if (!bindings || Object.getPrototypeOf(bindings) !== Object.prototype) throw Error();
      const key = Object.hasOwn(bindings, resource.origin) ? bindings[resource.origin] : undefined;
      if (key === undefined) return { url: expected };
      if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw Error();
      const issued = await fetch(expected, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { accept: 'application/json', authorization: `Bearer ${key}` },
      });
      if (issued.status !== 201 || !issued.body) { await issued.body?.cancel(); throw Error(); }
      const ticketReader = issued.body.getReader(), ticketChunks: Uint8Array[] = [];
      let ticketSize = 0;
      try {
        for (;;) {
          const { done, value } = await ticketReader.read();
          if (done) break;
          if ((ticketSize += value.byteLength) > 1024) throw Error();
          ticketChunks.push(value);
        }
      } finally { await ticketReader.cancel(); }
      const { url } = JSON.parse(Buffer.concat(ticketChunks).toString('utf8'));
      if (typeof url !== 'string' || !url.startsWith(expected + '?ticket=') || !/^[A-Za-z0-9_-]{43}$/.test(url.slice(expected.length + 8))) throw Error();
      return { url };
    } catch { throw new McpUserError('mcp.accountUnavailable'); }
  }
  /** Structured operator-facing control plane; never sends OAuth material to a model. */
  webHost(cwd: string) {
    const op = (owner: string): McpOperator => ({ owner: `web:${owner}`, cwd, notify: () => {} });
    const owned = (owner: string, id: string) => {
      const flow = this.logins.get(id);
      if (!flow || flow.owner !== `web:${owner}`) throw new Error('MCP login not found');
      return flow;
    };
    return {
      list: async () => ({ servers: (await this.entries(cwd)).filter(e => 'url' in e.config && e.config.enabled !== false).map(e => ({ name: e.name })) }),
      accountSetup: (server: string) => this.accountSetup(server, cwd, true),
      start: async (owner: string, server: string) => {
        await this.beginLogin(server, op(owner));
        const flow = [...this.logins.values()].find(f => f.owner === `web:${owner}` && f.name === server && ['starting', 'waiting'].includes(f.state));
        if (!flow) throw new Error('MCP sign-in did not start');
        return { id: flow.id, status: flow.state };
      },
      status: (owner: string, id: string) => { const flow = owned(owner, id); return { status: flow.state, ...(flow.state === 'waiting' && flow.authorizationUrl ? { url: flow.authorizationUrl } : {}) }; },
      submit: async (owner: string, id: string, redirectUrl: string) => {
        owned(owner, id);
        if (typeof redirectUrl !== 'string' || /[\r\n]/.test(redirectUrl)) throw new Error('Invalid redirect URL');
        await this.execute(`auth ${id} ${redirectUrl}`, op(owner)); return { status: 'submitted' };
      },
      cancel: async (owner: string, id: string) => { owned(owner, id); await this.execute(`cancel ${id}`, op(owner)); return { status: 'cancelled' }; },
    };
  }
  async execute(args: string, op: McpOperator): Promise<string> {
    try { return await this.executeInner(args, op); } catch (error) { return localizeError(error, op.language ?? "en"); }
  }
  private async executeInner(args: string, op: McpOperator): Promise<string> {
    if (this.stopping) throw new McpUserError("mcp.shuttingDown");
    const locale = op.language ?? "en";
    const match = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(args.trim());
    const action = match?.[1] ?? "status", name = match?.[2], rest = match?.[3];
    if (action === "help") return message(op.language ?? "en", "mcp.help");
    if (action === "available") {
      if (name || rest) throw Error("Use /mcp available");
      return this.available(op);
    }
    if (action === "status" || action === "list" || action === "tools") {
      if (rest || (action === "tools" && !name)) throw Error("Use /mcp status [name] or /mcp tools <name>");
      return this.status(name, op, action === "tools");
    }
    if (action === "auth" || action === "cancel") {
      // Resolve only this authenticated actor/conversation's flows. Exact IDs
      // remain compatible; names select a pending sign-in, never another owner.
      const own = [...this.logins.values()].filter(f => f.owner === op.owner);
      const byId = own.find(f => f.id === name);
      const named = own.filter(f => f.name === name && ["starting", "waiting"].includes(f.state));
      if (!byId && named.length > 1) throw new McpUserError("mcp.multiple");
      const flow = byId ?? named[0] ?? own.find(f => f.name === name);
      if (!name || !flow) throw new McpUserError("mcp.loginNotFound");
      if (!["starting", "waiting"].includes(flow.state)) throw new McpUserError("mcp.notPending");
      if (action === "cancel") { if (rest) throw Error("Use /mcp cancel <server-name|login-id>"); this.abortLogin(flow); return message(locale, "mcp.cancelRequested"); }
      if (!rest || rest.length > 8192 || !flow.finishRedirect) throw new McpUserError("mcp.notWaiting");
      let url: URL; try { url = new URL(rest); } catch { throw new McpUserError("mcp.invalidRedirect"); }
      if (!/^(https?:)$/.test(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new McpUserError("mcp.loopback");
      if (JSON.stringify(await this.entry(flow.name, op.cwd)) !== flow.fingerprint) { flow.controller.abort(); throw new McpUserError("mcp.changed"); }
      flow.finishRedirect(rest);
      return message(locale, "mcp.redirectReceived");
    }
    if ((action === "enable" || action === "disable") && !name) {
      if (rest) throw Error("Use /mcp enable|disable [name]");
      if (action === "disable") for (const flow of this.logins.values()) this.abortLogin(flow);
      await this.opts.setEnabled(action === "enable"); this.dropPool(); await this.opts.changed();
      return message(locale, "mcp.globalChanged", { state: message(locale, action === "enable" ? "mcp.enabled" : "mcp.disabled") });
    }
    if (!name) throw new McpUserError("mcp.help");
    if (action === "add" || action === "edit") {
      if (!rest) throw Error("Use /mcp add|edit <name> <url or JSON configuration>");
      let raw: unknown;
      try {
        if (rest.startsWith("-- ")) { const [command, ...args] = mcpArguments(rest.slice(3)); raw = { command, args }; }
        else if (rest.startsWith("--url ")) raw = { url: rest.slice(6).trim() };
        else raw = /^https?:\/\//.test(rest) ? { url: rest } : JSON.parse(rest);
      } catch { throw new McpUserError("mcp.invalidConfig"); }
      const sdk = await this.sdk(), value = sdk.validate(name, raw);
      if (typeof value === "string") throw Error("Invalid MCP server configuration (values withheld)");
      await this.mutate(name, op.cwd, old => { if (action === "add" && old !== undefined) throw new McpUserError("mcp.exists"); return value; }, action === "add");
      if (value.enabled !== false) await this.opts.setEnabled(true);
      await this.opts.changed();
      return message(locale, "mcp.saved", { name, state: message(locale, value.enabled === false ? "mcp.disabled" : "mcp.enabled") });
    }
    if (action === "remove") { if (rest) throw Error("Use /mcp remove <name>"); await this.mutate(name, op.cwd, () => undefined); return message(locale, "mcp.removed", { name }); }
    if (["enable", "disable", "connect", "reconnect", "disconnect"].includes(action)) {
      if (rest) throw Error("Unexpected MCP arguments");
      const enabled = !["disable", "disconnect"].includes(action);
      await this.mutate(name, op.cwd, old => ({ ...(old as object), enabled }));
      if (enabled) { await this.opts.setEnabled(true); await this.opts.changed(); return this.status(name, op); }
      return message(locale, "mcp.serverDisabled", { name });
    }
    if (action === "exposure") {
      if (!["direct", "codemode", "deferred", "hidden"].includes(rest ?? "")) throw Error("Use /mcp exposure <name> direct|codemode|deferred|hidden");
      await this.mutate(name, op.cwd, old => ({ ...(old as object), exposure: rest })); return message(locale, "mcp.exposureChanged", { name, exposure: rest! });
    }
    if (action === "account") {
      if (rest) throw new McpUserError('mcp.accountUsage');
      const setup = await this.accountSetup(name, op.cwd, !!op.ui);
      if (!op.ui) return message(locale, 'mcp.accountLink', setup);
      // Account tickets are bearer credentials. Render only in the attached TUI;
      // never return them as a command result or send them through notify().
      await op.ui.custom(message(locale, 'mcp.accountDialog'), {
        render: width => setup.url.match(new RegExp(`.{1,${Math.max(1, width)}}`, 'g')) ?? [],
        handleInput: data => data === '\r' || data === '\n' ? { value: '' } : undefined,
      });
      return message(locale, 'mcp.accountDialogClosed');
    }
    if (action === "login") { if (rest) throw Error("Use /mcp login <name>"); return this.beginLogin(name, op); }
    if (action === "logout") {
      if (rest) throw Error("Use /mcp logout <name>");
      // While a logout runs, no dashboard connection to this server may be opened or kept (barrier), and the pool is
      // emptied again afterwards: a connection that slipped in before the barrier is closed after the credentials are gone.
      this.signingOut.add(name); this.dropPool(name);
      try {
        const entry = await this.entry(name, op.cwd), c = await this.connection(entry, op.cwd);
        try {
          if (!c.oauthUrl) throw Error("This server uses configured credentials rather than OAuth");
          for (const flow of this.logins.values()) if (flow.name === name) this.abortLogin(flow);
          await Promise.all([...this.logins.values()].filter(f => f.name === name).map(f => f.finished));
          this.credentials!.remove(name, c.oauthUrl); await this.opts.changed();
        } finally { await c.close(); }
      } finally { this.dropPool(name); this.signingOut.delete(name); }
      return message(locale, "mcp.signedOut", { name });
    }
    throw new McpUserError("mcp.help");
  }
  async menu(op: McpOperator): Promise<string> {
    try { return await this.menuInner(op); } catch (error) { return localizeError(error, op.language ?? "en"); }
  }
  private async menuInner(op: McpOperator): Promise<string> {
    const locale = op.language ?? "en";
    const ui = op.ui;
    if (!ui) return (await this.status(undefined, op)) + "\n\n" + message(op.language ?? "en", "mcp.help");
    const entries = await this.entries(op.cwd);
    const name = await ui.select(message(locale, "mcp.menuServers"), [...entries.map(e => ({ id: e.name, label: message(locale, "mcp.menuServer", { name: e.name, state: message(locale, e.config.enabled === false ? "mcp.disabled" : "mcp.enabled") }) })), { id: "+add", label: message(locale, "mcp.addServer") }, { id: "+help", label: message(locale, "mcp.menuHelp") }]);
    if (!name) return message(locale, "mcp.menuCancelled");
    if (name === "+help") return message(op.language ?? "en", "mcp.help");
    if (name === "+add") {
      const server = await ui.prompt(message(locale, "mcp.serverName"));
      if (!server) return message(locale, "mcp.menuCancelled");
      const transport = await ui.select(message(locale, "mcp.transport"), [{ id: "http", label: message(locale, "mcp.http") }, { id: "stdio", label: message(locale, "mcp.stdio") }]);
      if (!transport) return message(locale, "mcp.menuCancelled");
      let config: Record<string, unknown>;
      if (transport === "stdio") {
        const command = await ui.prompt(message(locale, "mcp.executable")), args = await ui.prompt(message(locale, "mcp.arguments"));
        if (!command) return message(locale, "mcp.menuCancelled");
        config = { command, args: mcpArguments(args) };
      } else {
        const url = await ui.prompt(message(locale, "mcp.endpoint"));
        if (!url) return message(locale, "mcp.menuCancelled");
        config = { url };
      }
      return this.execute(`add ${server} ${JSON.stringify(config)}`, op);
    }
    const action = await ui.select(name, ["status", "tools", "connect", "disconnect", "login", "logout", "edit", "remove", "exposure"].map(id => ({ id, label: message(locale, `mcp.action.${id}` as MessageKey) })));
    if (!action) return message(locale, "mcp.menuCancelled");
    if (action === "remove" && !(await ui.confirm(message(locale, "mcp.confirmRemove", { name })))) return message(locale, "mcp.menuCancelled");
    let value = "";
    if (action === "edit") value = await ui.prompt(message(locale, "mcp.replacement"));
    if (action === "exposure") value = await ui.select(message(locale, "mcp.toolExposure"), ["direct", "codemode", "deferred", "hidden"].map(id => ({ id, label: id })));
    if (["edit", "exposure"].includes(action) && !value) return message(locale, "mcp.menuCancelled");
    return this.execute(`${action} ${name}${value ? " " + value : ""}`, op);
  }
  // One connection per server. Creation is shared (concurrent first calls await the same promise) and a
  // connection is closed only when nobody uses it: the idle timer starts when the last user is done.
  private readonly signingOut = new Set<string>();
  /** Raised by every change that must end running dashboard use (logout, disable, configuration). A call that began under an older value never executes. */
  private epoch = 0;
  private readonly pool = new Map<string, { opening: Promise<McpConnection>; fingerprint: string; users: number; timer?: NodeJS.Timeout }>();
  private async withPooled<T>(entry: McpServerEntry, cwd: string, run: (connection: McpConnection) => Promise<T>, epoch = this.epoch): Promise<T> {
    if (epoch !== this.epoch) throw Error("MCP configuration changed; retry");
    if (this.signingOut.has(entry.name)) throw Error("MCP server is being signed out");
    const fingerprint = JSON.stringify([entry.config, entry.scope]);
    let held = this.pool.get(entry.name);
    if (held && held.fingerprint !== fingerprint) {
      this.pool.delete(entry.name); clearTimeout(held.timer);
      const old = held; void old.opening.then(connection => connection.close()).catch(() => {});
      held = undefined;
    }
    if (!held) {
      held = { opening: this.connection(entry, cwd), fingerprint, users: 0 };
      this.pool.set(entry.name, held);
      held.opening.catch(() => { if (this.pool.get(entry.name) === held) this.pool.delete(entry.name); });
    }
    const mine = held; clearTimeout(mine.timer); mine.users++;
    try { const connection = await mine.opening; if (epoch !== this.epoch) throw Error("MCP configuration changed; retry"); return await run(connection); }
    finally {
      mine.users--;
      if (mine.users === 0 && this.pool.get(entry.name) === mine) {
        mine.timer = setTimeout(() => { if (mine.users === 0 && this.pool.get(entry.name) === mine) { this.pool.delete(entry.name); void mine.opening.then(connection => connection.close()).catch(() => {}); } }, DASHBOARD_IDLE_MS);
        mine.timer.unref?.();
      }
    }
  }
  /** Closes pooled dashboard connections (all, or one server). Called whenever credentials or configuration change. */
  private dropPool(name?: string): void {
    this.epoch++;
    for (const [key, held] of [...this.pool]) {
      if (name !== undefined && key !== name) continue;
      this.pool.delete(key); clearTimeout(held.timer);
      void held.opening.then(connection => connection.close()).catch(() => {});
    }
  }
  private async dashboardEntries(cwd: string) {
    if (!this.opts.enabled() || this.stopping) return [];
    return (await this.entries(cwd)).filter(entry => entry.config.enabled !== false && entry.config.exposure !== "hidden");
  }
  /**
   * Tools that generated dashboards may call: those of the MCP servers the operator configured and enabled.
   * `kind: "read"` only when the server itself declares readOnlyHint; everything else is a write. Names come from
   * `dashboardToolName`: for plain-word server/tool names they equal what PI shows the model (`mcp__<server>__<tool>`);
   * any other pair gets `mcph_<hash>_…`, which differs from the model's tool list (PI there replaces characters and only
   * hashes on collision). The workspace plugin therefore tells WebUI turns those names (`<dashboard_tools>`).
   */
  async dashboardTools(cwd: string): Promise<Array<DashboardTool & { server: string; tool: string }>> {
    const found: Array<DashboardTool & { server: string; tool: string }> = [];
    const taken = new Set<string>();
    for (const entry of await this.dashboardEntries(cwd)) {
      try {
        await this.withPooled(entry, cwd, async connection => {
          await connection.getClient();
          for (const tool of connection.tools) {
            if (entry.config.toolExposure?.[tool.name] === "hidden") continue;
            // The name depends ONLY on (server, tool), never on discovery order or on which other tools exist or are
            // hidden: a name a dashboard was given can never later resolve to a different tool. A name that the plain
            // form cannot carry unambiguously (characters replaced, or too long) always gets the hash of the exact pair.
            const name = dashboardToolName(entry.name, tool.name);
            if (taken.has(name)) continue; // only an identical pair could repeat; never rename
            taken.add(name);
            found.push({ name, kind: tool.annotations?.readOnlyHint === true ? "read" : "write", server: entry.name, tool: tool.name,
              ...(tool.description ? { description: tool.description.slice(0, 300) } : {}) });
          }
        });
      } catch { continue; }
    }
    return found.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "read" ? -1 : 1));
  }
  /** Fixed observation protocol, not a generic dashboard tool grant. Forgejo
   * ci_runs is a listing endpoint; older servers omit readOnlyHint. Resolve
   * only the operator's global HTTP server, never a project override or URL. */
  async forgejoRuns(server: string, repo: string, signal: AbortSignal, page = 1): Promise<unknown> {
    if (!this.opts.enabled() || this.stopping || !/^forgejo-[a-z0-9]+$/.test(server) ||
        !/^[\w-]+\/[\w.-]+$/.test(repo) || repo.includes('..')) throw Error('Invalid CI source');
    const epoch = this.epoch, sdk = await this.sdk(), cwd = this.opts.agentDir;
    const config = sdk.load(this.opts.agentDir, cwd, false);
    const entry = config.servers.find(s => s.name === server);
    if (config.errors.length || !entry || !('url' in entry.config) || !entry.config.url || entry.config.enabled === false ||
        entry.config.exposure === 'hidden' || entry.config.toolExposure?.ci_runs === 'hidden') throw Error('CI source unavailable');
    return this.withPooled(entry, cwd, async connection => {
      await connection.getClient();
      if (epoch !== this.epoch || !this.opts.enabled() || this.stopping || !connection.callTool ||
          !connection.tools.some(t => t.name === 'ci_runs' && t.annotations?.readOnlyHint !== false)) throw Error('CI unavailable');
      const result = await connection.callTool('ci_runs', page===1 ? {repo} : {repo,page}, {signal,timeoutMs:15000});
      if (epoch !== this.epoch || result.isError || signal.aborted) throw Error('CI observation failed');
      return result.structuredContent ?? JSON.parse(result.content?.find(c => c.type === 'text')?.text ?? 'null');
    });
  }
  /** Runs one currently exposed tool, independent of dashboard catalog pagination. */
  async dashboardCall(cwd: string, name: string, args: Record<string, unknown>, options: { readOnly?: boolean; signal?: AbortSignal } = {}): Promise<unknown> {
    if (typeof name !== "string" || !args || typeof args !== "object" || Array.isArray(args)) throw Error("Invalid dashboard tool call");
    const epoch = this.epoch; // everything below is valid only for this configuration state
    // Resolved fresh: the kind used for the decision is the one the server declares NOW, for exactly this tool.
    const tool = (await this.dashboardTools(cwd)).find(item => item.name === name);
    if (!tool) throw Error("Dashboard tool not found");
    if (options.readOnly === true && tool.kind !== "read") throw Error("Dashboard tool is not read-only");
    const entry = (await this.dashboardEntries(cwd)).find(item => item.name === tool.server);
    // The entry may have changed since the lookup: what runs must be visible in the entry that runs it.
    if (!entry || entry.config.toolExposure?.[tool.tool] === "hidden") throw Error("Dashboard tool not found");
    const result = await this.withPooled(entry, cwd, async connection => {
      if (typeof connection.callTool !== "function") throw Error("This MCP connection cannot run tools");
      // A read claim is decided on what the SERVER declares right now: ask it again instead of trusting the cached list.
      let current = connection.tools.find(item => item.name === tool.tool);
      if (options.readOnly === true) {
        const client = await connection.getClient() as { listTools?: () => Promise<Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>> };
        if (typeof client.listTools !== "function") throw Error("Dashboard tool is not read-only");
        current = (await client.listTools()).find(item => item.name === tool.tool);
        if (current?.annotations?.readOnlyHint !== true) throw Error("Dashboard tool is not read-only");
      }
      if (!current) throw Error("Dashboard tool not found");
      if (epoch !== this.epoch) throw Error("MCP configuration changed; retry");
      return connection.callTool(tool.tool, args, { signal: options.signal });
    }, epoch);
    const text = (result.content ?? []).filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
    if (result.isError) throw Error(text.slice(0, 500) || "Tool failed");
    let value: unknown = result.structuredContent;
    if (value === undefined) { try { value = JSON.parse(text); } catch { value = text; } }
    if (Buffer.byteLength(JSON.stringify(value) ?? "") > DASHBOARD_MAX_RESULT) throw Error("Tool result too large for a dashboard");
    return value;
  }
  /** What plugins receive: bound to the agent's working directory, nothing else about MCP is exposed. */
  dashboardHost(cwd: string): DashboardToolHost {
    return { list: async () => (await this.dashboardTools(cwd)).map(({ name, kind, description }) => ({ name, kind, ...(description ? { description } : {}) })),
      call: (name, args, options) => this.dashboardCall(cwd, name, args, options) };
  }
  async close(): Promise<void> {
    for (const held of this.pool.values()) { clearTimeout(held.timer); void held.opening.then(connection => connection.close()).catch(() => {}); }
    this.pool.clear();
    this.stopping = true;
    for (const flow of this.logins.values()) this.abortLogin(flow);
    await Promise.allSettled([...this.logins.values()].map(f => f.finished));
  }
}
