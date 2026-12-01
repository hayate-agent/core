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
  assert.match(reopened.instructions(), /"author":"agent"/);
  await assert.rejects(rules.change({ ...input("x"), sessionKey: "dispatch:child:claim" }, { key: "w", text: "worker rule", expectedRevision: 4 }, async () => true, () => true), /Main sets them/);
});
test("operator rules take precedence: the agent cannot change them, the operator can override agent rules", async t => {
  const { rules } = await fixture(t);
  await rules.change(input("Runbooks gehören nach Notion."), { key: "runbooks", text: "Runbooks gehören nach Notion.", expectedRevision: 0 }, async () => true, () => true, true);
  assert.equal(rules.snapshot().rules[0].author, undefined, "operator-authored");
  await assert.rejects(rules.change({ ...input("x"), continuationDepth: 1 }, { key: "runbooks", text: "Runbooks in Git", expectedRevision: 1 }, async () => true, () => true), /only the operator/);
  await assert.rejects(rules.change(input("x"), { key: "runbooks", expectedRevision: 1, remove: true }, async () => false, () => true, true), /only the operator/);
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
