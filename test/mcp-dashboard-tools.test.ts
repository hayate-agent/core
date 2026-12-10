import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpManagement, dashboardToolName, type McpOperator } from "../src/mcp-management.js";
import { SettingsService } from "../src/settings.js";

// A real stdio MCP server (separate process, JSON-RPC), not a stub of our own classes.
const SERVER = `
import { createInterface } from 'node:readline';
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const tools = [
  { name: 'list_tickets', description: 'Open tickets', inputSchema: { type: 'object', properties: { team: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'close-ticket', inputSchema: { type: 'object', properties: { id: { type: 'number' } } }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'unmarked', inputSchema: { type: 'object', properties: {} } },
  { name: 'broken', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'secret', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  ...(process.argv[3] === 'many' ? Array.from({ length: 64 }, (_, i) => ({ name: 'read_' + i, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } })) : []),
];
import { existsSync } from 'node:fs';
// A server that changes its mind: once <flag> exists, list_tickets is no longer read-only.
const flipped = () => existsSync(process.argv[2] ?? '/nonexistent');
const current = () => tools.map(tool => tool.name === 'list_tickets' && flipped() ? { ...tool, annotations: { readOnlyHint: false } } : tool);
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'ado', version: '1' } } });
  if (m.method === 'tools/list') return send({ id: m.id, result: { tools: current() } });
  if (m.method === 'tools/call') {
    const { name, arguments: args } = m.params;
    if (name === 'list_tickets') return send({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ tickets: [{ id: 1, team: args.team ?? 'all' }] }) }] } });
    if (name === 'close-ticket') return send({ id: m.id, result: { content: [{ type: 'text', text: 'closed ' + args.id }] } });
    if (name === 'broken') return send({ id: m.id, result: { isError: true, content: [{ type: 'text', text: 'ADO unavailable' }] } });
    return send({ id: m.id, result: { content: [{ type: 'text', text: 'x'.repeat(600000) }] } });
  }
  send({ id: m.id, result: {} });
});
`;

// "close-ticket" contains a character that is not allowed in a name, so its name carries the hash of the exact (server, tool) pair.
const CLOSE = dashboardToolName("ado", "close-ticket");

async function fixture(t: import("node:test").TestContext, enabled = true, many = false) {
  const home = await mkdtemp(path.join(os.tmpdir(), "hayate-mcp-dashboard-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const settings = new SettingsService(path.join(home, "settings.local.yaml"), { mcp: { enabled } }); await settings.load();
  const manager = new McpManagement({ agentDir: home, enabled: () => settings.effective().mcp!.enabled, setEnabled: v => settings.setMcpEnabled(v), changed: async () => {} });
  t.after(() => manager.close());
  const server = path.join(home, "ado.mjs"); await writeFile(server, SERVER);
  const op: McpOperator = { cwd: home, owner: "owner/session", notify: () => {} };
  await manager.execute(`add ado -- "${process.execPath}" "${server}" "${path.join(home, "flip")}"${many ? " many" : ""}`, op);
  return { home, manager, op, settings };
}

test("dashboards get the tools of enabled MCP servers; only server-declared read-only tools count as reads", async t => {
  const f = await fixture(t);
  const tools = await f.manager.dashboardHost(f.home).list();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool.kind]));
  assert.equal(byName.mcp__ado__list_tickets, "read");
  assert.equal(byName[CLOSE], "write", "explicitly not read-only");
  assert.equal(byName.mcp__ado__unmarked, "write", "no mark means write, never read");
  assert.ok(tools.every(tool => /^[A-Za-z0-9_.:-]{1,80}$/.test(tool.name)), "names are valid for the dashboard protocol");
});

test("a dashboard can call an exposed write after more than 64 reads", async t => {
  const f = await fixture(t, true, true); const host = f.manager.dashboardHost(f.home);
  assert.ok((await host.list()).findIndex(tool => tool.name === CLOSE) >= 64);
  await assert.rejects(host.call(CLOSE, { id: 7 }, { readOnly: true }), /not read-only/);
  assert.equal(await host.call(CLOSE, { id: 7 }), "closed 7");
});

test("a dashboard can run a read tool and gets the data, a failing tool reports the error", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  assert.deepEqual(await host.call("mcp__ado__list_tickets", { team: "it" }), { tickets: [{ id: 1, team: "it" }] });
  assert.equal(await host.call(CLOSE, { id: 7 }), "closed 7");
  await assert.rejects(host.call("mcp__ado__broken", {}), /ADO unavailable/);
});

test("only listed tools are reachable; oversized results and bad input are refused", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await assert.rejects(host.call("mcp__ado__nope", {}), /not found/);
  await assert.rejects(host.call("list_tickets", {}), /not found/, "the raw server tool name is not an address");
  await assert.rejects(host.call("mcp__ado__secret", {}), /too large/);
  await assert.rejects(host.call("mcp__ado__list_tickets", [] as unknown as Record<string, unknown>), /Invalid/);
});

test("with MCP switched off, or a server disabled or hidden, dashboards have no tools at all", async t => {
  const f = await fixture(t);
  assert.ok((await f.manager.dashboardHost(f.home).list()).length > 0);
  await f.manager.execute("disable ado", f.op);
  assert.deepEqual(await f.manager.dashboardHost(f.home).list(), []);
  await f.manager.execute("enable ado", f.op);
  assert.ok((await f.manager.dashboardHost(f.home).list()).length > 0);
  await f.manager.execute("exposure ado hidden", f.op);
  assert.deepEqual(await f.manager.dashboardHost(f.home).list(), []);
  const off = await fixture(t, false);
  await off.settings.setMcpEnabled(false);
  assert.deepEqual(await off.manager.dashboardHost(off.home).list(), []);
  await assert.rejects(off.manager.dashboardHost(off.home).call("mcp__ado__list_tickets", {}), /not found/);
});

test("the read-only decision is made on the tool at execution time, and concurrent first calls share one connection", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await assert.rejects(host.call(CLOSE, { id: 1 }, { readOnly: true }), /not read-only/);
  await assert.rejects(host.call("mcp__ado__unmarked", {}, { readOnly: true }), /not read-only/);
  assert.deepEqual(await host.call("mcp__ado__list_tickets", {}, { readOnly: true }), { tickets: [{ id: 1, team: "all" }] });
  const fresh = await fixture(t); const other = fresh.manager.dashboardHost(fresh.home);
  const results = await Promise.all(Array.from({ length: 6 }, () => other.call("mcp__ado__list_tickets", {}, { readOnly: true })));
  assert.equal(results.length, 6);
  assert.equal((fresh.manager as unknown as { pool: Map<string, unknown> }).pool.size, 1, "one pooled connection per server");
});

test("a tool that stops being read-only on the server is refused on the read path at once, without touching internals", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  assert.deepEqual(await host.call("mcp__ado__list_tickets", {}, { readOnly: true }), { tickets: [{ id: 1, team: "all" }] });
  assert.equal((await host.list()).find(tool => tool.name === "mcp__ado__list_tickets")?.kind, "read");
  await writeFile(path.join(f.home, "flip"), "1");   // the server now declares list_tickets as a write; our connection still has the old list
  await assert.rejects(host.call("mcp__ado__list_tickets", {}, { readOnly: true }), /not read-only/);
  assert.deepEqual(await host.call("mcp__ado__list_tickets", {}), { tickets: [{ id: 1, team: "all" }] }, "without the read claim it is an ordinary (confirmed) call");
});

test("the execution-time check alone stops a stale read decision", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await host.list();
  const mgr = f.manager as unknown as { dashboardTools: (cwd: string) => Promise<unknown[]>; pool: Map<string, { opening: Promise<{ tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }> }> };
  const real = mgr.dashboardTools.bind(mgr);
  mgr.dashboardTools = async cwd => { const list = await real(cwd) as Array<{ name: string; kind: string }>; return list.map(item => item.name === CLOSE ? { ...item, kind: "read" } : item); };
  await assert.rejects(host.call(CLOSE, { id: 3 }, { readOnly: true }), /not read-only/, "even when the lookup is stale, the connection's own tool mark decides");
});

test("the lookup alone also stops a read claim: a tool the fresh list marks as write is refused even if the connection still says read", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await host.list();
  const mgr = f.manager as unknown as { dashboardTools: (cwd: string) => Promise<unknown[]> };
  const real = mgr.dashboardTools.bind(mgr);
  mgr.dashboardTools = async cwd => (await real(cwd) as Array<{ name: string; kind: string }>).map(item => item.name === "mcp__ado__list_tickets" ? { ...item, kind: "write" } : item);
  await assert.rejects(host.call("mcp__ado__list_tickets", {}, { readOnly: true }), /not read-only/);
});

test("a name issued to a dashboard never resolves to a different tool when other tools appear, hide or collide", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  const before = new Map((await host.list()).map(tool => [tool.name, tool.name]));
  // hide a tool of the server: names of the others must not move
  await writeFile(path.join(f.home, "mcp.json"), JSON.stringify({ mcpServers: { ado: { command: process.execPath, args: [path.join(f.home, "ado.mjs"), path.join(f.home, "flip")], toolExposure: { list_tickets: "hidden" } } } }));
  const after = (await host.list()).map(tool => tool.name);
  assert.ok(!after.includes("mcp__ado__list_tickets"), "the hidden tool is gone");
  for (const name of after) assert.ok(before.has(name), `${name} existed before with the same name`);
  await assert.rejects(host.call("mcp__ado__list_tickets", {}), /not found/);
  // `close-ticket` sanitizes to close_ticket: the name carries a hash of the exact pair, so a tool literally called close_ticket can never take it over
  const closing = after.find(name => name === CLOSE)!;
  assert.match(closing, /^mcph_[0-9a-f]{16}_/, "an altered name is tied to the exact (server, tool) pair");
  assert.equal(await host.call(closing, { id: 4 }), "closed 4");
});

test("logging out or changing a server closes the pooled connection, so a dashboard cannot keep using it", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await host.list();
  const pool = (f.manager as unknown as { pool: Map<string, unknown> }).pool;
  assert.equal(pool.size, 1);
  await f.manager.execute("disable ado", f.op);
  assert.equal(pool.size, 0, "a configuration change drops the pooled connection");
  await f.manager.execute("enable ado", f.op);
  await host.list(); assert.equal(pool.size, 1);
  (f.manager as unknown as { dropPool(name?: string): void }).dropPool("ado");
  assert.equal(pool.size, 0);
});

test("a logout attempt closes the pooled connection first, even when the server turns out not to use OAuth", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await host.list();
  const pool = (f.manager as unknown as { pool: Map<string, unknown> }).pool;
  assert.equal(pool.size, 1);
  await assert.rejects(f.manager.execute("logout ado", f.op), /configured credentials rather than OAuth/);
  assert.equal(pool.size, 0);
});

test("two different (server, tool) pairs never share a name, however underscores and odd characters are placed", () => {
  const servers = ["a", "a_b", "a__b", "_a", "a_", "a-b", "a.b", "A", "x".repeat(60), "a\0b", "a\0"];
  const tools = ["b", "b_c", "b__c", "c", "_c", "c_", "b-c", "b.c", "b c", "x".repeat(60), "mcp__a__b", "b\0c", "\0b\0c", "c"];
  const seen = new Map<string, string>();
  for (const server of servers) for (const tool of tools) {
    const name = dashboardToolName(server, tool);
    assert.match(name, /^[A-Za-z0-9_]{1,80}$/, `${server}/${tool}: valid for the dashboard protocol`);
    const pair = JSON.stringify([server, tool]);
    assert.ok(!seen.has(name) || seen.get(name) === pair, `${name} is shared by ${seen.get(name)} and ${pair}`);
    seen.set(name, pair);
    assert.equal(name, dashboardToolName(server, tool), "stable");
  }
  assert.notEqual(dashboardToolName("a", "b__c"), dashboardToolName("a__b", "c"), "the reported ambiguity");
  assert.notEqual(dashboardToolName("a\0b", "c"), dashboardToolName("a", "b\0c"), "a NUL inside a name cannot shift the boundary");
  assert.equal(dashboardToolName("ado", "wit_my_work_items"), "mcp__ado__wit_my_work_items", "ordinary tools keep the readable name PI shows");
  assert.ok(!dashboardToolName("a", "b__c").startsWith("mcp__"), "an altered name can never equal a plain one");
});

test("a dashboard call made while a logout is running is refused, and nothing stays pooled afterwards", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  const mgr = f.manager as unknown as { pool: Map<string, unknown>; entry: (name: string, cwd: string) => Promise<unknown>; connection: (entry: unknown, cwd: string) => Promise<{ oauthUrl?: string; close(): Promise<void> }> };
  await host.list(); assert.equal(mgr.pool.size, 1);
  // Make the logout stop half way (it has begun, the credentials are not removed yet) and run dashboard calls there.
  const realConnection = mgr.connection.bind(mgr);
  let during: PromiseSettledResult<unknown>[] = []; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  mgr.connection = async (entry, cwd) => {
    const connection = await realConnection(entry, cwd);
    if (!started) {
      started = true;  // this is the logout's own connection: it now waits while dashboard calls arrive
      during = await Promise.allSettled([host.call("mcp__ado__list_tickets", {}, { readOnly: true }), host.list()]);
      release();
    }
    return connection;
  };
  await assert.rejects(f.manager.execute("logout ado", f.op), /configured credentials rather than OAuth/);
  await gate;
  assert.equal(during[0].status, "rejected", "a call during the logout is refused");
  assert.match(String((during[0] as PromiseRejectedResult).reason), /signed out|not found/);
  assert.equal(mgr.pool.size, 0, "nothing pooled once the logout is over");
});

test("global disable closes pooled connections and dashboards then have no tools", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  const pool = (f.manager as unknown as { pool: Map<string, unknown> }).pool;
  await host.list(); assert.equal(pool.size, 1);
  await f.manager.execute("disable", f.op);
  assert.equal(pool.size, 0);
  assert.deepEqual(await host.list(), []);
});

test("a connection that ends up in the pool while a logout runs is closed when the logout ends", async t => {
  const f = await fixture(t);
  const mgr = f.manager as unknown as { pool: Map<string, unknown>; connection: (entry: unknown, cwd: string) => Promise<unknown> };
  let closed = 0; const real = mgr.connection.bind(mgr);
  mgr.connection = async (entry, cwd) => {
    // the logout is in progress: something places a live connection in the pool anyway
    mgr.pool.set("ado", { opening: Promise.resolve({ close: async () => { closed++; } }), fingerprint: "x", users: 0 });
    return real(entry, cwd);
  };
  await assert.rejects(f.manager.execute("logout ado", f.op), /configured credentials rather than OAuth/);
  assert.equal(mgr.pool.size, 0, "the pool is empty after the logout");
  assert.equal(closed, 1, "and the connection that slipped in was closed, not just forgotten");
});

test("a tool hidden between lookup and execution is not run", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  const mgr = f.manager as unknown as { dashboardTools: (cwd: string) => Promise<unknown[]> };
  const real = mgr.dashboardTools.bind(mgr);
  mgr.dashboardTools = async cwd => {
    const list = await real(cwd);   // the lookup still sees the tool ...
    await writeFile(path.join(f.home, "mcp.json"), JSON.stringify({ mcpServers: { ado: { command: process.execPath, args: [path.join(f.home, "ado.mjs"), path.join(f.home, "flip")], toolExposure: { list_tickets: "hidden" } } } }));
    return list;                    // ... and the operator hides it right after
  };
  await assert.rejects(host.call("mcp__ado__list_tickets", {}, { readOnly: true }), /not found/);
});

test("a call that began before a disable/config change cannot reopen the dropped pool and run", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  const mgr = f.manager as unknown as { pool: Map<string, unknown>; dashboardEntries: (cwd: string) => Promise<unknown[]> };
  await host.list();
  const real = mgr.dashboardEntries.bind(mgr);
  let tools = 0;
  mgr.dashboardEntries = async cwd => {
    const entries = await real(cwd);       // the call has its snapshot of the enabled server ...
    if (++tools === 2) await f.manager.execute("disable ado", f.op);   // ... and the operator disables it before the connection is used
    return entries;
  };
  await assert.rejects(host.call("mcp__ado__list_tickets", {}, { readOnly: true }), /changed|not found/);
  assert.equal(mgr.pool.size, 0, "the stale call did not put a connection back");
});

test("a change that lands while the call waits for its connection stops it before any further request to the server", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await host.list();
  const mgr = f.manager as unknown as { pool: Map<string, { opening: Promise<{ getClient(): Promise<{ listTools(): Promise<unknown[]> }>; callTool: (...a: unknown[]) => unknown }> }>; dropPool(): void };
  const held = mgr.pool.get("ado")!; const connection = await held.opening;
  const client = await connection.getClient(); const realList = client.listTools.bind(client);
  let requests = 0, ran = false, uses = 0;
  client.listTools = async () => { requests++; return realList(); };
  const realCall = connection.callTool.bind(connection); connection.callTool = (...a: unknown[]) => { ran = true; return realCall(...a); };
  const opening = held.opening;
  // 1st use is the tool lookup, 2nd use is the call itself: the change lands while the call waits for the connection.
  // A thenable that counts every await of the connection (a plain promise's .then runs only once).
  held.opening = { then: (resolve: (c: unknown) => unknown, reject: (e: unknown) => unknown) => { if (++uses === 2) mgr.dropPool(); return opening.then(resolve, reject); },
    catch: (reject: (e: unknown) => unknown) => opening.catch(reject) } as unknown as typeof opening;
  await assert.rejects(host.call("mcp__ado__list_tickets", {}, { readOnly: true }), /changed/);
  assert.equal(ran, false, "the tool was not run");
  assert.equal(requests, 0, "and the server was not even asked to re-check");
});

test("a change between the read-only re-check and the call stops the call (checked right before it runs)", async t => {
  const f = await fixture(t); const host = f.manager.dashboardHost(f.home);
  await host.list();
  const held = await (f.manager as unknown as { pool: Map<string, { opening: Promise<{ getClient(): Promise<{ listTools(): Promise<unknown[]> }>; callTool: (...a: unknown[]) => unknown }> }> }).pool.get("ado")!.opening;
  let ran = false; const realCall = held.callTool.bind(held); held.callTool = (...a: unknown[]) => { ran = true; return realCall(...a); };
  const client = await held.getClient(); const list = client.listTools.bind(client);
  client.listTools = async () => { const tools = await list(); (f.manager as unknown as { dropPool(): void }).dropPool(); return tools; };   // the change lands during the re-check
  await assert.rejects(host.call("mcp__ado__list_tickets", {}, { readOnly: true }), /changed/);
  assert.equal(ran, false, "the tool was not run");
});
