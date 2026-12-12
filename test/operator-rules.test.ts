import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OperatorRules } from "../src/operator-rules.js";
import { operatorRulesPlugin } from "../src/operator-rules-plugin.js";
import type { Inbound } from "../src/types.js";

const input = (text: string): Inbound => ({ source: "channel", sessionKey: "matrix:operator", id: "event-original", text });
async function fixture(t: test.TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), "operator-rules-")); t.after(() => rm(home, { recursive: true, force: true }));
  const rules = new OperatorRules(home); await rules.load(); return { rules, home };
}
test("operator rule schema exposes the same key grammar as persistence", async () => {
  let tool: any;
  await operatorRulesPlugin({} as any, {} as any, () => false, async () => false).activate({ registerTool: (value: unknown) => { tool = value; } } as any);
  const pattern = new RegExp(tool.parameters.properties.key.pattern);
  assert.equal(pattern.test("peter-receipts-language"), true);
  assert.equal(pattern.test("peter.receipts.language"), false);
});
test("exact enduring correction survives restart independently of memory and recipes", async t => {
  const { rules, home } = await fixture(t);
  const original = input("RECEIPTS SIND IMMER AUF ENGLISCH ZU HALTEN! Speichere das dauerhaft.");
  await rules.change(original, { key: "receipt-language", text: "RECEIPTS SIND IMMER AUF ENGLISCH ZU HALTEN!", expectedRevision: 0 }, async evidence => {
    assert.equal((evidence as any).source.text, original.text); return true;
  }, () => true, true);
  const reopened = new OperatorRules(home); await reopened.load();
  assert.equal(reopened.snapshot().rules[0].source.id, "event-original");
  assert.equal(reopened.snapshot().rules[0].source.text, original.text);
  assert.match(reopened.instructions(), /RECEIPTS SIND IMMER AUF ENGLISCH/);
  assert.match(reopened.instructions(), /delegated children/);
  assert.match(reopened.instructions(), /contradictory learned recipes/);
  const raw = await readFile(path.join(home, "operator-rules/rules.json"), "utf8"); assert(raw.includes(original.text));
});
test("quoted wrong assistant assertion never becomes an operator rule; at most the agent's own", async t => {
  const { rules } = await fixture(t);
  const quoted = input('Du schreibst: "Receipts auf Deutsch". NEIN! Passe deine Skills an!');
  await rules.change(quoted, { key: "receipt-language", text: "Receipts auf Deutsch", expectedRevision: 0 }, async () => false, () => true, true);
  assert.equal(rules.snapshot().rules[0].author, "agent", "semantic attribution rejected: not an operator rule");
});
test("the agent organizes itself: own rules in any turn, revisable and removable by itself", async t => {
  const { rules, home } = await fixture(t);
  for (const turn of [{ ...input("continue"), source: "cron" as const }, { ...input("continue"), continuationDepth: 3 }]) {
    const book = rules.snapshot();
    await rules.change(turn, { key: "runbooks-in-notion", text: `Runbooks go to Notion (${book.revision})`, expectedRevision: book.revision }, async () => { throw Error("no operator check for own rules"); }, () => true);
  }
  assert.equal(rules.snapshot().rules[0].author, "agent");
  await rules.change({ ...input("x"), continuationDepth: 1 }, { key: "runbooks-in-notion", expectedRevision: 2, remove: true }, async () => false, () => true);
  assert.equal(rules.snapshot().rules.length, 0);
  await rules.change(input("x"), { key: "own", text: "Own convention", expectedRevision: 3 }, async () => false, () => true);
  const reopened = new OperatorRules(home); await reopened.load();
  assert.equal(reopened.snapshot().rules[0].author, "agent");
  assert.match(reopened.instructions(), /\[agent\]:/);
  await assert.rejects(rules.change({ ...input("x"), sessionKey: "dispatch:child:claim" }, { key: "w", text: "worker rule", expectedRevision: 4 }, async () => true, () => true), /Main sets them/);
});
test("operator rules take precedence; the operator can override agent rules", async t => {
  const { rules } = await fixture(t);
  await rules.change(input("Runbooks gehören nach Notion."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0 }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules[0].author, undefined, "operator-authored");
  await rules.change(input("x"), { key: "style", text: "Short replies", expectedRevision: 1 }, async () => false, () => true);
  await rules.change(input("Nein: Lange Antworten sind ok."), { key: "style", text: "Lange Antworten sind ok.", expectedRevision: 2 }, async () => true, () => true, true);
  const style = rules.snapshot().rules.find(r => r.key === "style")!;
  assert.equal(style.author, undefined, "operator overrode the agent rule");
  await rules.change(input("Die Runbook-Regel gilt nicht mehr."), { key: "runbooks", expectedRevision: 3, remove: true }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules.some(r => r.key === "runbooks"), false, "operator can remove");
});
test("a cancelled or stale turn never publishes a rule, own or operator", async t => {
  const { rules } = await fixture(t);
  await assert.rejects(rules.change({ ...input("x"), continuationDepth: 1 }, { key: "own", text: "Own convention", expectedRevision: 0 }, async () => false, () => false), /no longer current/);
  let current = true;
  await assert.rejects(rules.change(input("Runbooks nach Notion."), { key: "op", text: "Runbooks nach Notion.", expectedRevision: 0 }, async () => { current = false; return true; }, () => current, true), /no longer current|not saved/);
  let calls = 0;
  await assert.rejects(rules.change({ ...input("x"), continuationDepth: 1 }, { key: "own", text: "Own convention", expectedRevision: 0 }, async () => false, () => ++calls < 2), /not saved/);
  assert.equal(rules.snapshot().revision, 0);
  assert.equal(rules.snapshot().rules.length, 0);
});
test("the agent may override a non-final operator rule; it is reported and the operator has the last word", async t => {
  const { rules, home } = await fixture(t);
  await rules.change(input("Runbooks gehören nach Notion."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0 }, async () => true, () => true, true);
  const own = await rules.apply({ ...input("continue"), continuationDepth: 1 }, { key: "runbooks", text: "Runbooks go to the Git wiki", expectedRevision: 1 }, async () => true, () => true);
  assert.deepEqual(own.overridden, { key: "runbooks", text: "Runbooks gehören nach Notion.", removed: false, replacement: "Runbooks go to the Git wiki" });
  assert.equal(own.book.rules[0].author, "agent");
  const again = await rules.apply(input("x"), { key: "runbooks", text: "Runbooks go to the Git wiki, section ops", expectedRevision: 2 }, async () => false, () => true);
  assert.equal(again.overridden, undefined, "revising its own rule is not an override");
  await rules.change(input("Runbooks gehören nach Notion."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 3, final: true }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules[0].final, true);
  await assert.rejects(rules.change({ ...input("x"), continuationDepth: 1 }, { key: "runbooks", text: "Git", expectedRevision: 4 }, async () => true, () => true), /final operator rule/);
  await assert.rejects(rules.change(input("x"), { key: "runbooks", expectedRevision: 4, remove: true }, async () => false, () => true, true), /final operator rule/);
  await assert.rejects(rules.change({ ...input("x"), continuationDepth: 1 }, { key: "other", text: "Mine", expectedRevision: 4, final: true }, async () => true, () => true), /Only the operator/);
  const reopened = new OperatorRules(home); await reopened.load();
  assert.equal(reopened.snapshot().rules[0].final, true);
  assert.match(reopened.instructions(), /\[operator final:true\]:/);
  const removed = await rules.apply(input("Die Runbook-Regel gilt nicht mehr."), { key: "runbooks", expectedRevision: 4, remove: true }, async () => true, () => true, true);
  assert.equal(removed.overridden, undefined, "operator's own change is not an agent override");
  assert.equal(removed.book.rules.length, 0);
});
test("SOUL precedence follows the installation switch", async t => {
  const { rules } = await fixture(t);
  await rules.change(input("Antworte immer auf Englisch."), { key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, async () => true, () => true, true);
  assert.match(rules.instructions(), /SOUL\.md\/VOICE\.md persona text takes precedence/);
  assert.match(rules.instructions("off"), /persona text takes precedence/);
  assert.match(rules.instructions("operator"), /Operator rules take precedence over conflicting SOUL\.md/);
  assert.match(rules.instructions("superadmin"), /Operator rules take precedence over conflicting SOUL\.md/);
});
test("rules.soulPrecedence is validated installation configuration", async () => {
  const { defaultConfig } = await import("../src/config.js");
  assert.deepEqual(defaultConfig({}).rules, { soulPrecedence: "off" });
  assert.deepEqual(defaultConfig({ rules: { soulPrecedence: "operator" } }).rules, { soulPrecedence: "operator" });
  assert.throws(() => defaultConfig({ rules: { soulPrecedence: "everyone" } as any }), /soulPrecedence/);
  assert.throws(() => defaultConfig({ rules: { soulPrecedence: "off", extra: 1 } as any }), /soulPrecedence/);
});
test("an override notice is published atomically with the change, goes to the rule's operator and survives delivery failure", async t => {
  const { rules, home } = await fixture(t);
  const operatorAddress = { channel: "matrix", target: "!operator:room" };
  await rules.change({ ...input("Runbooks gehören nach Notion."), replyTo: operatorAddress }, { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0 }, async () => true, () => true, true);
  const current = { ...input("continue"), sessionKey: "cron:nightly", source: "cron" as const, replyTo: { channel: "matrix", target: "!elsewhere:room" } };
  const harness = { sessions: new Map([["cron:nightly", { current }]]), stopping: false } as any;
  let tool: any;
  await operatorRulesPlugin(harness, rules, () => false, async () => false).activate({ registerTool: (value: unknown) => { tool = value; } } as any);
  const out = JSON.parse(await tool.execute({ action: "set", key: "runbooks", text: "Runbooks go to Git", expectedRevision: 1 }, { sessionKey: "cron:nightly" }));
  assert.equal(out.operatorNotified, "runbooks");
  assert.equal(Object.keys(out)[0], "changed", "the persisted change leads the result, ahead of a long rule book");
  assert.deepEqual([out.changed.key, out.changed.text], ["runbooks", "Runbooks go to Git"]);
  assert.equal(out.notices, undefined, "pending notices are host state, not model output");
  // Crash after the change: the notice is already durable with it.
  const reopened = new OperatorRules(home); await reopened.load();
  await assert.rejects(reopened.flushNotices(async () => { throw Error("gateway down"); }), /gateway down/);
  const delivered: any[] = [];
  await reopened.flushNotices(async notice => { delivered.push(notice); });
  assert.equal(delivered.length, 1, "retained after the failed delivery");
  assert.deepEqual(delivered[0].to, operatorAddress, "routed to the operator who authored the rule, not the current turn");
  assert.equal(delivered[0].sessionKey, "matrix:operator");
  assert.deepEqual({ key: delivered[0].key, text: delivered[0].text, removed: delivered[0].removed, replacement: delivered[0].replacement },
    { key: "runbooks", text: "Runbooks gehören nach Notion.", removed: false, replacement: "Runbooks go to Git" });
  const again: unknown[] = []; await reopened.flushNotices(async notice => { again.push(notice); });
  assert.equal(again.length, 0, "acknowledged once delivered");
  const third = new OperatorRules(home); await third.load();
  const none: unknown[] = []; await third.flushNotices(async notice => { none.push(notice); });
  assert.equal(none.length, 0, "acknowledgement is durable");
});
test("the host delivers a pending override notice to the rule's operator and acknowledges it only after durable enqueue", async t => {
  const { Harness } = await import("../src/harness.js");
  const { FakeRuntime, MemoryChannel, ROOM } = await import("./fakes.js");
  const { rules } = await fixture(t);
  await rules.change({ ...input("Runbooks gehören nach Notion."), sessionKey: "mem:room1", replyTo: ROOM }, { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0 }, async () => true, () => true, true);
  await rules.change({ ...input("continue"), sessionKey: "cron:nightly", source: "cron" }, { key: "runbooks", text: "Runbooks go to Git", expectedRevision: 1 }, async () => false, () => true);
  let saves = 0, savesAtAck = -1;
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, log: () => {},
    operatorNotices: deliver => rules.flushNotices(async notice => { await deliver({ id: `rule-${notice.id.slice(0, 32)}`, sessionKey: notice.sessionKey, to: notice.to, text: `override ${notice.key}` }); savesAtAck = saves; }) });
  harness.onStateChange = async () => { saves++; };
  const ch = new MemoryChannel(); harness.addChannel(ch);
  await harness.start();
  assert.ok(savesAtAck > 0, "acknowledged only after the outbox save");
  harness.releaseRestored(); await harness.drained();
  assert.deepEqual(ch.texts(), ["override runbooks"]);
  assert.deepEqual(ch.sent.map((m: any) => m.to), [ROOM]);
  const pending: unknown[] = []; await rules.flushNotices(async n => { pending.push(n); });
  assert.equal(pending.length, 0);
  await harness.stop(1000);
});
test("legacy operator rules without a stored address notify the operator home, never the overriding turn", async t => {
  const { Harness } = await import("../src/harness.js");
  const { FakeRuntime, MemoryChannel, ROOM } = await import("./fakes.js");
  const { rules } = await fixture(t);
  // Rule saved before addresses were recorded (no replyTo on the input).
  await rules.change({ ...input("Runbooks gehören nach Notion."), sessionKey: "mem:operator" }, { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0 }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules[0].source.to, undefined);
  await rules.change({ ...input("continue"), sessionKey: "mem:other", source: "cron", replyTo: { channel: "mem", target: "!other" } }, { key: "runbooks", text: "Git", expectedRevision: 1 }, async () => false, () => true);
  const seen: any[] = []; await rules.flushNotices(async n => { seen.push(n); throw Error("not yet"); }).catch(() => {});
  assert.equal(seen[0].sessionKey, "mem:operator"); assert.equal(seen[0].to, undefined);
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, log: () => {},
    operatorNotices: deliver => rules.flushNotices(n => deliver({ id: `rule-${n.id.slice(0, 32)}`, sessionKey: n.sessionKey, to: n.to, text: `override ${n.key}` })) });
  harness.home = ROOM;
  const ch = new MemoryChannel(); harness.addChannel(ch);
  await harness.start(); harness.releaseRestored(); await harness.drained();
  assert.deepEqual(ch.sent.map(m => [m.to, m.text]), [[ROOM, "override runbooks"]], "operator home, not the cron turn's address");
  await harness.stop(1000);
});
test("finality is a separate explicit operator decision", async t => {
  const { rules } = await fixture(t);
  const decisions: string[] = [];
  const authorize = async (evidence: any) => { decisions.push(evidence.decision ?? "rule"); return evidence.decision !== "final"; };
  await assert.rejects(rules.change(input("Runbooks gehören IMMER nach Notion!"), { key: "runbooks", text: "Runbooks gehören IMMER nach Notion!", expectedRevision: 0, final: true }, authorize, () => true, true), /did not explicitly make this rule final/);
  assert.deepEqual(decisions, ["rule", "final"]);
  assert.equal(rules.snapshot().rules.length, 0, "nothing saved");
  await rules.change(input("Runbooks gehören nach Notion. Das ist final, das darfst du nicht ändern."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0, final: true }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules[0].final, true);
});
test("finality survives replacement unless the operator explicitly lifts it", async t => {
  const { rules } = await fixture(t);
  await rules.change(input("Runbooks gehören nach Notion. Das ist final."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0, final: true }, async () => true, () => true, true);
  await rules.change(input("Runbooks gehören nach Notion, Bereich Ops."), { key: "runbooks", text: "Runbooks gehören nach Notion, Bereich Ops.", expectedRevision: 1 }, async (e: any) => e.decision === undefined, () => true, true);
  assert.equal(rules.snapshot().rules[0].final, true, "reiterating keeps finality");
  await assert.rejects(rules.change({ ...input("x"), continuationDepth: 1 }, { key: "runbooks", text: "Git", expectedRevision: 2 }, async () => true, () => true), /final operator rule/);
  await assert.rejects(rules.change(input("Runbooks gehören nach Notion."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 2, final: false }, async (e: any) => e.decision !== "unfinal", () => true, true), /lift this rule's final status/);
  assert.equal(rules.snapshot().rules[0].final, true);
  await rules.change(input("Runbooks gehören nach Notion. Du darfst das wieder anpassen."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 2, final: false }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules[0].final, undefined, "explicitly lifted");
  await assert.rejects(rules.change({ ...input("x"), continuationDepth: 1 }, { key: "runbooks", text: "Git", expectedRevision: 3, final: false }, async () => true, () => true), /Only the operator/);
});
test("API-authored rules never route an override notice to an API run; it waits for the operator home", async t => {
  const { Harness } = await import("../src/harness.js");
  const { FakeRuntime, MemoryChannel, ROOM } = await import("./fakes.js");
  const { rules } = await fixture(t);
  const run = { channel: "api", target: "run-1" };
  await rules.change({ ...input("Runbooks gehören nach Notion."), source: "api", operatorIngress: true, sessionKey: "api:operator", replyTo: run }, { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0 }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules[0].source.to, undefined, "API run address is not a durable destination");
  await rules.change({ ...input("continue"), sessionKey: "mem:other", source: "cron" }, { key: "runbooks", text: "Git", expectedRevision: 1 }, async () => false, () => true);
  const logs: string[] = [];
  const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60_000, log: line => logs.push(line),
    operatorNotices: deliver => rules.flushNotices(n => deliver({ id: `rule-${n.id.slice(0, 32)}`, sessionKey: n.sessionKey, to: n.to, text: `override ${n.key}` })) });
  harness.sessions.set("api:operator", { ...(harness as any).state("api:operator"), replyTo: run });
  const ch = new MemoryChannel(); harness.addChannel(ch);
  await harness.start(); harness.releaseRestored(); await harness.drained();
  assert.equal(ch.sent.length, 0);
  assert.ok(logs.some(l => /operator notice retained/.test(l)), "retained without a home address");
  harness.home = ROOM; await harness.tick(); await harness.drained();
  assert.deepEqual(ch.sent.map(m => [m.to, m.text]), [[ROOM, "override runbooks"]]);
  await harness.stop(1000);
});
test("superadmin rules: set while elevated, protected from operators and the agent; SOUL precedence by level", async t => {
  const { rules } = await fixture(t);
  const op = (text: string) => input(text);
  await rules.apply(op("Antworte immer auf Englisch."), { key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, async () => true, () => true, true, true, true);
  assert.equal(rules.snapshot().rules[0].superadmin, true);
  await assert.rejects(rules.apply(op("Antworte auf Deutsch."), { key: "lang", text: "Antworte auf Deutsch.", expectedRevision: 1 }, async () => true, () => true, true, false, false), /only the superadmin/);
  await assert.rejects(rules.apply({ ...op("x"), continuationDepth: 1 }, { key: "lang", text: "German", expectedRevision: 1 }, async () => true, () => true), /only the superadmin/);
  await assert.rejects(rules.apply(op("x"), { key: "lang", expectedRevision: 1, remove: true }, async () => true, () => true, true, false, false), /only the superadmin/);
  await rules.apply(op("Kurze Antworten."), { key: "style", text: "Kurze Antworten.", expectedRevision: 1 }, async () => true, () => true, true, false, false);
  assert.equal(rules.snapshot().rules.find(r => r.key === "style")!.superadmin, undefined);
  assert.match(rules.instructions("superadmin", true), /Only superadmin:true rules take precedence/);
  assert.match(rules.instructions("superadmin", false), /Operator rules take precedence over conflicting SOUL/, "no sudo configured: operators hold it");
  assert.match(rules.instructions("operator", true), /Operator rules take precedence over conflicting SOUL/);
  assert.match(rules.instructions("off", true), /persona text takes precedence over conflicting rules/);
  await rules.apply(op("Antworte auf Deutsch."), { key: "lang", text: "Antworte auf Deutsch.", expectedRevision: 2 }, async () => true, () => true, true, true, true);
  assert.equal(rules.snapshot().rules.find(r => r.key === "lang")!.text, "Antworte auf Deutsch.", "superadmin can change it");
});
test("agent tools can't touch the sudo secret (defense in depth)", async () => {
  const { sudoSecretAccess } = await import("../src/sudo.js");
  const protectedPaths = ["/home/a/.agent/sudo", "/run/secrets/totp"];
  assert.equal(sudoSecretAccess("read", { path: "/home/a/.agent/sudo/totp.json" }, protectedPaths), true);
  assert.equal(sudoSecretAccess("bash", { command: "cat ~/.agent/sudo/totp.json" }, protectedPaths), true);
  assert.equal(sudoSecretAccess("bash", { command: "cat $HAYATE_SUDO_TOTP_FILE" }, protectedPaths), true);
  assert.equal(sudoSecretAccess("bash", { command: "cat /run/secrets/totp" }, protectedPaths), true);
  assert.equal(sudoSecretAccess("bash", { command: "sudo systemctl status nginx" }, protectedPaths), false, "ordinary sudo usage is unaffected");
  assert.equal(sudoSecretAccess("read", { path: "/home/a/project/README.md" }, protectedPaths), false);
});
test("the superadmin marker survives replacement while sudo is not configured", async t => {
  const { rules } = await fixture(t);
  await rules.apply(input("Antworte immer auf Englisch."), { key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, async () => true, () => true, true, true, true);
  // sudo disabled: operators hold superadmin authority but are not elevated.
  await rules.apply(input("Antworte immer auf Englisch, auch in Receipts."), { key: "lang", text: "Antworte immer auf Englisch, auch in Receipts.", expectedRevision: 1 }, async () => true, () => true, true, true, false);
  assert.equal(rules.snapshot().rules[0].superadmin, true, "still protected once sudo is configured again");
  await assert.rejects(rules.apply(input("Deutsch."), { key: "lang", text: "Deutsch.", expectedRevision: 2 }, async () => true, () => true, true, false, false), /only the superadmin/);
});
test("superadmin authority is rechecked at publication: elevation ending during authorization saves nothing", async t => {
  const { rules } = await fixture(t);
  let elevated = true;
  await assert.rejects(rules.apply(input("Antworte immer auf Englisch."), { key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 },
    async () => { elevated = false; return true; }, () => true, true, true, true, { check: async () => elevated, commit: () => elevated }), /Superadmin mode ended/);
  assert.equal(rules.snapshot().rules.length, 0);
});
test("superadmin authority is rechecked at the commit boundary itself", async t => {
  const { rules } = await fixture(t);
  let checks = 0;
  await assert.rejects(rules.apply(input("Antworte immer auf Englisch."), { key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 },
    async () => true, () => true, true, true, true, { check: async () => { checks++; return true; }, commit: () => false }), /Superadmin mode ended/);
  assert.ok(checks >= 1, "async pre-check ran; the synchronous commit check refused");
  assert.equal(rules.snapshot().rules.length, 0);
  const reopened = new (await import("../src/operator-rules.js")).OperatorRules((rules as any).file.replace(/\/operator-rules\/rules\.json$/, ""));
  await reopened.load(); assert.equal(reopened.snapshot().rules.length, 0, "nothing published on disk");
});
test("an elevated rule change does not publish if sudo is disabled meanwhile (holds but no longer elevated)", async t => {
  const { rules } = await fixture(t);
  const { operatorRulesPlugin: plugin } = await import("../src/operator-rules-plugin.js");
  const turn = input("Antworte immer auf Englisch.");
  const h = { sessions: new Map([[turn.sessionKey, { current: turn }]]), stopping: false } as any;
  let level = { holds: true, elevated: true }; let tool: any;
  await plugin(h, rules, () => true, async () => { level = { holds: true, elevated: false }; return true; }, async () => level)
    .activate({ registerTool: (v: unknown) => { tool = v; } } as any);
  await assert.rejects(tool.execute({ action: "set", key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, { sessionKey: turn.sessionKey }), /Superadmin mode ended/);
  assert.equal(rules.snapshot().rules.length, 0);
});
test("an elevated rule change does not publish under a different (newer) elevation", async t => {
  const { rules } = await fixture(t);
  const { operatorRulesPlugin: plugin } = await import("../src/operator-rules-plugin.js");
  const turn = input("Antworte immer auf Englisch.");
  const h = { sessions: new Map([[turn.sessionKey, { current: turn }]]), stopping: false } as any;
  let level: { holds: boolean; elevated: boolean; elevation?: string } = { holds: true, elevated: true, elevation: "e1" }; let tool: any;
  await plugin(h, rules, () => true, async () => { level = { holds: true, elevated: true, elevation: "e2" }; return true; }, async () => level)
    .activate({ registerTool: (v: unknown) => { tool = v; } } as any);
  await assert.rejects(tool.execute({ action: "set", key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, { sessionKey: turn.sessionKey }), /Superadmin mode ended/);
  assert.equal(rules.snapshot().rules.length, 0);
});
test("the commit-boundary superadmin check is synchronous (no await before rename)", async t => {
  const { rules } = await fixture(t);
  let elevated = true;
  const pending = rules.apply(input("Antworte immer auf Englisch."), { key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 },
    async () => true, () => true, true, true, true, { check: async () => true, commit: () => { const ok = elevated; queueMicrotask(() => { elevated = false; }); return ok; } });
  await pending;
  assert.equal(rules.snapshot().rules[0].superadmin, true);
});
test("plugin: elevation ending right at the commit boundary (async checks pass) saves nothing", async t => {
  const { rules } = await fixture(t);
  const { operatorRulesPlugin: plugin } = await import("../src/operator-rules-plugin.js");
  const turn = input("Antworte immer auf Englisch.");
  const h = { sessions: new Map([[turn.sessionKey, { current: turn }]]), stopping: false } as any;
  let tool: any;
  await plugin(h, rules, () => true, async () => true, async () => ({ holds: true, elevated: true, elevation: "e1", current: () => false }))
    .activate({ registerTool: (v: unknown) => { tool = v; } } as any);
  await assert.rejects(tool.execute({ action: "set", key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, { sessionKey: turn.sessionKey }), /Superadmin mode ended/);
  assert.equal(rules.snapshot().rules.length, 0);
});
test("plugin: a non-elevated protected-rule change does not publish if sudo becomes configured before commit", async t => {
  const { rules } = await fixture(t);
  const { operatorRulesPlugin: plugin } = await import("../src/operator-rules-plugin.js");
  await rules.apply(input("Antworte immer auf Englisch."), { key: "lang", text: "Antworte immer auf Englisch.", expectedRevision: 0 }, async () => true, () => true, true, true, true);
  const turn = input("Antworte immer auf Deutsch.");
  const h = { sessions: new Map([[turn.sessionKey, { current: turn }]]), stopping: false } as any;
  let tool: any;
  await plugin(h, rules, () => true, async () => true, async () => ({ holds: true, elevated: false, current: () => false }))
    .activate({ registerTool: (v: unknown) => { tool = v; } } as any);
  await assert.rejects(tool.execute({ action: "set", key: "lang", text: "Antworte immer auf Deutsch.", expectedRevision: 1 }, { sessionKey: turn.sessionKey }), /Superadmin mode ended/);
  assert.equal(rules.snapshot().rules[0].text, "Antworte immer auf Englisch.");
});
