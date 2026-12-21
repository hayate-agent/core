import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { LocalSessionHistory } from "../src/session-history.js";
import { PluginHost } from "../src/plugins.js";
import { sessionQueryHost } from "../src/session-query-host.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const line = (x: unknown) => JSON.stringify(x) + "\n";
const header = (n: number) => line({ type: "session", id: uuid(n), version: 3, timestamp: "2026-12-09T09:29:06Z" });
const msg = (id: string, parent: string | null, role: string, text: string) =>
  line({ type: "message", id, parentId: parent, timestamp: "2026-12-09T09:30:00Z", message: { role, content: [{ type: "text", text }] } });

async function setup(t: any, key = "plugin:workspaces:abc") {
  const home = await mkdtemp(path.join(os.tmpdir(), "hayate-sq-complete-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = key.replaceAll(":", "_");
  await mkdir(path.join(home, "sessions", dir), { recursive: true });
  await writeFile(path.join(home, "sessions", dir, ".hayate-history-owner.json"), JSON.stringify({ version: 1, key }));
  const host = new PluginHost();
  await host.load([], { home, agent: "fixture", cwd: home }, [], [], [await sessionQueryHost(new LocalSessionHistory(home))]);
  t.after(() => host.stop());
  const tool = host.tools.get("plugin_session_query")!;
  const call = async (input: any, sessionKey = key) => JSON.parse(await tool.execute(input, { sessionKey }));
  return { home, dir, key, call };
}

test("earlier chat is found by text, by id, all branches, thinking, custom messages and compaction included", async t => {
  const { home, dir, call } = await setup(t, "plugin:workspaces:current");
  const prior = "plugin_workspaces_18f45a83-b120-4938-b174-481b0d5278f8", priorKey = "plugin:workspaces:18f45a83-b120-4938-b174-481b0d5278f8";
  await mkdir(path.join(home, "sessions", prior), { recursive: true });
  await writeFile(path.join(home, "sessions", prior, ".hayate-history-owner.json"), JSON.stringify({ version: 1, key: priorKey }));
  await writeFile(path.join(home, "sessions", prior, "a.jsonl"), header(1) + msg("u", null, "user", "ResearchModule GeoData Notification konzept")
    + msg("dead", "u", "assistant", "ABANDONED_BRANCH_TEXT") + msg("a", "u", "assistant", "antwort")
    + line({ type: "custom_message", id: "cm", parentId: "a", customType: "ctx", content: "CUSTOM_MESSAGE_TEXT" })
    + line({ type: "compaction", id: "cp", parentId: "cm", summary: "COMPACTION_SUMMARY", firstKeptEntryId: "a", tokensBefore: 5 }));
  await writeFile(path.join(home, "sessions", dir, "b.jsonl"), header(2) + msg("u2", null, "user", "weiter"));
  // Only workspace-scoped local conversations may span chats; here the operator-scope identity is what links them.
  const identity = { agent: "fixture", operator: "karsten" };
  const { migrateSingleOperatorHistory } = await import("../src/history-ownership.js");
  await migrateSingleOperatorHistory(path.join(home, "sessions"), identity);
  const host = new PluginHost();
  await host.load([], { home, agent: "fixture", cwd: home }, [], [], [await sessionQueryHost(new LocalSessionHistory(home, undefined, identity))]);
  t.after(() => host.stop());
  const tool = host.tools.get("plugin_session_query")!;
  const q = async (input: any) => JSON.parse(await tool.execute(input, { sessionKey: "plugin:workspaces:current" }));
  const found = await q({ op: "search", search: "ResearchModule GeoData Notification" });
  assert.equal(found.rows.length, 1);
  assert.equal(found.coverage.complete, true);
  for (const needle of ["ABANDONED_BRANCH_TEXT", "CUSTOM_MESSAGE_TEXT", "COMPACTION_SUMMARY"]) assert.equal((await q({ op: "search", search: needle })).rows.length, 1, needle);
  const byUuid = await q({ op: "read", sessionId: "18f45a83-b120-4938-b174-481b0d5278f8" });
  assert.equal(byUuid.ok, true);
  assert.ok(byUuid.rows.length >= 5);
  assert.equal((await q({ op: "sessions", sessionId: uuid(1) })).rows.length, 1);
});

test("operator catalog can find old tasks beyond the snapshot directory window without widening ownership", async t => {
  const { home, key, dir } = await setup(t, "plugin:workspaces:current");
  const identity = { agent: "fixture", operator: "operator" };
  const root = path.join(home, "sessions");
  const current = new LocalSessionHistory(home, undefined, identity);
  async function mark(directory: string, owner = identity) {
    const folder = path.join(root, directory);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, ".hayate-history-operator.json"), line({ version: 1, ...owner, directory }));
  }
  await mark(dir);
  await mark("a-old-task");
  await mark("a-other-operator", { ...identity, operator: "other" });
  await writeFile(path.join(root, "a-old-task", "a.jsonl"), header(5) + msg("u", null, "user", "OLD_TASK_REFERENCE"));
  await writeFile(path.join(root, "a-other-operator", "a.jsonl"), header(6) + msg("u", null, "user", "OLD_TASK_REFERENCE"));
  for (let i = 0; i < 1000; i += 25)
    await Promise.all(Array.from({ length: 25 }, (_, offset) => mark(`z-filler-${i + offset}`)));
  const catalog = await current.catalog(key);
  assert.equal(catalog.scope, "agent-operator");
  assert.ok(catalog.allowed.includes(dir));
  assert.ok(catalog.files.some(file => file.dir === "a-old-task"));
  assert.ok(!catalog.allowed.includes("a-other-operator"));
  assert.deepEqual(catalog.reasons, ["other_operator_excluded"]);
  const host = new PluginHost();
  await host.load([], { home, agent: "fixture", cwd: home }, [], [], [await sessionQueryHost(current)]);
  t.after(() => host.stop());
  const query = host.tools.get("plugin_session_query")!;
  const result = JSON.parse(await query.execute({ op: "search", search: "OLD_TASK_REFERENCE" }, { sessionKey: key }));
  assert.equal(result.coverage.complete, true);
  assert.equal(result.rows.length, 1);
  const read = JSON.parse(await query.execute({ op: "read", sessionId: result.rows[0].session_id }, { sessionKey: key }));
  assert.ok(read.rows.some((row: { text: string }) => row.text === "OLD_TASK_REFERENCE"));
  const added = path.join(root, "a-old-task", "added.jsonl");
  await writeFile(added, header(7));
  const warm = await current.catalog(key);
  assert.deepEqual(warm.allowed, catalog.allowed);
  assert.ok(warm.files.some(file => file.path === added));
  await rm(added);
  assert.ok(!(await current.catalog(key)).files.some(file => file.path === added));
  await mark("a-old-task", { ...identity, operator: "other" });
  const revoked = await current.catalog(key);
  assert.ok(!revoked.allowed.includes("a-old-task"));
  assert.ok(!revoked.files.some(file => file.dir === "a-old-task"));
});

test("parallel calls are queued, never rejected as busy", async t => {
  const { home, dir, call } = await setup(t);
  await writeFile(path.join(home, "sessions", dir, "a.jsonl"), header(1) + msg("u", null, "user", "VAL-S-APP-001 MessageProxy"));
  const results = await Promise.all([call({ op: "search", search: "VAL-S-APP-001" }), call({ op: "search", search: "MessageProxy" }), call({ op: "status" }), call({ op: "schema" })]);
  for (const r of results) { assert.equal(r.ok, true); assert.notEqual(r.error, "busy"); }
  assert.equal(results[0].rows.length, 1);
  assert.equal(results[1].rows.length, 1);
});

test("a huge session file is indexed completely and read back in full", async t => {
  const { home, dir, call } = await setup(t);
  const big = "BIGTEXT " + "x".repeat(30 * 1024 * 1024) + " TAILMARK";
  let body = header(1);
  for (let i = 0; i < 6; i++) body += msg(`m${i}`, i ? `m${i - 1}` : null, "assistant", i === 5 ? big : `filler ${i}`);
  await writeFile(path.join(home, "sessions", dir, "a.jsonl"), body); // > 30 MB, one line > 30 MB
  const hit = await call({ op: "search", search: "TAILMARK" });
  assert.equal(hit.rows.length, 1);
  assert.equal(hit.coverage.complete, true);
  const sql = await call({ op: "sql", sql: "SELECT chars FROM events WHERE event_id='m5'" });
  assert.equal(sql.rows[0].chars, big.length);
  const page = await call({ op: "read", sessionId: hit.rows[0].session_id, eventId: "m5", textOffset: big.length - 9, maxChars: 20 });
  assert.equal(page.rows.find((r: any) => r.event_id === "m5").text, " TAILMARK");
});

test("appended entries are picked up incrementally; archives and stored tool results are searchable", async t => {
  const { home, dir, key, call } = await setup(t);
  const file = path.join(home, "sessions", dir, "a.jsonl");
  await writeFile(file, header(1) + msg("u", null, "user", "first"));
  assert.equal((await call({ op: "search", search: "first" })).rows.length, 1);
  await appendFile(file, msg("a", "u", "assistant", "LATER_APPENDED"));
  assert.equal((await call({ op: "search", search: "LATER_APPENDED" })).rows.length, 1);
  assert.equal((await call({ op: "sql", sql: "SELECT count(*) AS n FROM events" })).rows[0].n, 2, "no duplicates after re-index");

  const digest = sha(key);
  await mkdir(path.join(home, "session-archives", digest), { recursive: true });
  await writeFile(path.join(home, "session-archives", digest, "arch1.json"), JSON.stringify({ version: 1, id: "arch1", sourceSessionId: uuid(1), createdAt: "2026-12-09T10:00:00Z",
    retrospective: "RETRO_TEXT", forward: "FORWARD_TEXT", entries: [{ id: "e1", role: "user", text: "ARCHIVE_ENTRY" }] }));
  const art = path.join(home, "sessions", "tool-results", digest, sha(uuid(1)));
  await mkdir(art, { recursive: true });
  await writeFile(path.join(art, sha("x") + ".txt"), "line1\nARTIFACT_NEEDLE\nline3\n");
  for (const needle of ["RETRO_TEXT", "FORWARD_TEXT", "ARCHIVE_ENTRY", "ARTIFACT_NEEDLE"]) assert.equal((await call({ op: "search", search: needle })).rows.length, 1, needle);
  const status = await call({ op: "status" });
  assert.equal(status.files.archive.count, 1);
  assert.equal(status.files.artifact.count, 1);
});

test("index never leaks another conversation and is not queryable through raw tables", async t => {
  const { home, dir, call } = await setup(t);
  await writeFile(path.join(home, "sessions", dir, "a.jsonl"), header(1) + msg("u", null, "user", "MINE"));
  await mkdir(path.join(home, "sessions", "foreign"), { recursive: true });
  await writeFile(path.join(home, "sessions", "foreign", ".hayate-history-owner.json"), JSON.stringify({ version: 1, key: "foreign" }));
  await writeFile(path.join(home, "sessions", "foreign", "a.jsonl"), header(2) + msg("u", null, "user", "FOREIGN_SECRET"));
  assert.equal((await call({ op: "search", search: "FOREIGN_SECRET" }, "foreign")).rows.length, 1);
  assert.equal((await call({ op: "search", search: "FOREIGN_SECRET" })).rows.length, 0);
  for (const sql of ["SELECT * FROM raw_events", "SELECT * FROM sqlite_master", "SELECT text FROM event_fts"]) assert.equal((await call({ op: "sql", sql })).ok, false, sql);
  assert.doesNotMatch(JSON.stringify(await call({ op: "sql", sql: "SELECT text FROM events" })), /FOREIGN_SECRET/);
});
