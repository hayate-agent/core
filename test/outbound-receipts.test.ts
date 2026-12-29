import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { notionAction, notionOutcome, outboundReceipts } from "../src/outbound-receipts.js";
import { PiRuntime } from "../src/runtime/pi.js";

const page = "0123456789abcdef0123456789abcdef";
async function dir(t: { after(fn: () => Promise<void>): void }) {
  const home = await mkdtemp(path.join(os.tmpdir(), "hy-outbound-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("an action is listed with its exact wording and never becomes sent without an outcome", async t => {
  const home = await dir(t), receipts = outboundReceipts(home);
  const input = { key: "k1", kind: "edit" as const, session: "chat-a", gateway: "teams", target: "https://teams.example/1", text: "  Neuer\n**Text** ", messageId: "42", origin: "command" as const };
  const { id, existing } = await receipts.begin(input);
  assert.equal(existing, false);
  assert.deepEqual(await receipts.begin(input), { id, existing: true });
  assert.equal((await receipts.list()).messages[0].status, "sending");
  // After a restart nobody can settle it any more.
  assert.equal((await outboundReceipts(home).list()).messages[0].status, "uncertain");
  await receipts.settle(id, { status: "delivered", targetLabel: " Dana ", original: "Alter Text" });
  await receipts.settle(id, { status: "not_sent" });
  const [row] = (await receipts.list()).messages;
  assert.deepEqual([row.status, row.text, row.original, row.targetLabel, row.messageId, row.session, row.origin], ["delivered", input.text, "Alter Text", "Dana", "42", "chat-a", "command"]);
  const second = await receipts.begin({ ...input, key: "k2" });
  await receipts.settle(second.id, { status: "unchanged" });
  assert.equal((await receipts.list()).total, 1, "an unchanged state was not sent");
  assert.equal(await receipts.settle("0".repeat(64), { status: "delivered" }), false);
  await assert.rejects(receipts.begin({ ...input, kind: "send" as any, key: "k3" }));
});

test("Notion comments keep their wording in every accepted input shape", () => {
  assert.deepEqual(notionAction("mcp__notion__notion_create_comment", { page_id: page, markdown: "**Fertig**" }), { kind: "comment", gateway: "notion", target: `https://www.notion.so/${page}`, text: "**Fertig**" });
  assert.equal(notionAction("mcp__notion__notion_create_comment", { discussion_id: "d", rich_text: [{ text: { content: "Hallo " } }, { text: { content: "Ada" } }] })!.text, "Hallo Ada");
  assert.equal(notionAction("mcp__notion__API-create-a-comment", { parent: { page_id: page } })?.target, `https://www.notion.so/${page}`);
  assert.equal(notionAction("mcp__notion__notion_get_comments", { page_id: page }), undefined);
  assert.equal(notionAction("bash", {}), undefined);
  const body = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
  assert.equal(notionOutcome(body({ object: "comment" }), false).status, "delivered");
  assert.equal(notionOutcome(body({ object: "error", status: 403 }), false).status, "not_sent");
  assert.equal(notionOutcome(body({ object: "error", status: 502 }), true).status, "uncertain");
  assert.equal(notionOutcome([{ type: "text", text: "timed out" }], true).status, "uncertain");
});

test("other Notion calls that reach people keep what they say; private ones are not recorded", () => {
  const act = (name: string, input: unknown) => notionAction("mcp__notion__notion_" + name, input);
  assert.deepEqual(act("update_comment", { comment_id: "c1", markdown: "Neu" }), { kind: "edit", gateway: "notion", target: "notion", messageId: "c1", text: "Neu" });
  assert.deepEqual(act("delete_comment", { comment_id: "c1" }), { kind: "delete", gateway: "notion", target: "notion", messageId: "c1" });
  assert.deepEqual([act("set_comment_reaction", { comment_id: "c1", emoji: "👍", reacted: true })!.action, act("set_comment_reaction", { comment_id: "c1", emoji: "👍", reacted: false })!.action], ["set", "remove"]);
  const suggestion = act("create_suggested_edit", { page_id: "https://www.notion.so/team/Plan-" + page, old_text: "a", new_text: "b", comment: "Besser so" })!;
  assert.deepEqual([suggestion.kind, suggestion.target, suggestion.text], ["suggestion", `https://www.notion.so/${page}`, "Besser so\n\nb"]);
  const event = { summary: "Abnahme", period: { type: "DATE", start: { date: "2027-01-04" }, end: { date: "2027-01-04" } }, description: "Bitte vorbereiten", attendees: [{ email: "dana@example.test" }] };
  assert.equal(act("calendar_create_events", { timeZone: "UTC", events: [event, { ...event, summary: "Privat", attendees: [] }] })!.text, "Abnahme\n2027-01-04 – 2027-01-04\nBitte vorbereiten\ndana@example.test");
  assert.equal(act("calendar_create_events", { timeZone: "UTC", events: [{ ...event, attendees: undefined }] }), undefined);
  assert.equal(act("calendar_update_events", { updates: [{ updateType: "RSVP", event: { eventSummary: "Abnahme" }, rsvp: { responseStatus: "declined", comment: "Bin krank" } }] })!.text, "Abnahme\ndeclined\nBin krank");
  assert.deepEqual([act("calendar_cancel_events", { events: [{ eventId: "e", eventSummary: "Abnahme" }] })!.action, act("calendar_cancel_events", { events: [{ eventId: "e", eventSummary: "Abnahme" }] })!.text], ["cancel", "Abnahme"]);
  for (const name of ["fetch", "update_page", "get_comments", "calendar_list_events", "get_suggested_edit"]) assert.equal(act(name, { page_id: page }), undefined, name);
});

test("the runtime records a Notion comment before it runs, also from a script, and a refusal as not sent", async t => {
  const home = await dir(t), receipts = outboundReceipts(home); let refuse = false;
  const runtime = new PiRuntime({ cwd: home, sessionsDir: path.join(home, "sessions"), skillPaths: [], personaSections: async () => [], approvals: { mode: "off", tools: [] },
    outboundReceipts: receipts, finalToolGuard: () => { if (refuse) throw Error("no"); } } as any);
  const wrapped: any = await runtime.open("chat-a"), runner = wrapped.session.extensionRunner;
  t.after(() => wrapped.dispose());
  const call = (toolCallId: string, extra = {}) => ({ type: "tool_call", toolName: "mcp__notion__notion_create_comment", toolCallId, input: { page_id: page, markdown: `Text ${toolCallId}` }, ...extra });
  const nested = call("outer/1", { parentToolCallId: "outer" });
  assert.equal(await runner.emitToolCall(nested), undefined);
  assert.equal((await receipts.list()).messages[0].status, "sending");
  await runner.emitToolResult({ ...nested, type: "tool_result", content: [{ type: "text", text: JSON.stringify({ object: "comment", id: "c" }) }], isError: false });
  refuse = true;
  assert.equal((await runner.emitToolCall(call("blocked"))).block, true);
  await runner.emitToolCall({ type: "tool_call", toolName: "read", toolCallId: "other", input: { path: "x" } });
  const rows = (await receipts.list()).messages;
  assert.deepEqual(rows.map(row => [row.text, row.status, row.session, row.kind]).sort(), [["Text blocked", "not_sent", "chat-a", "comment"], ["Text outer/1", "delivered", "chat-a", "comment"]]);
});

test("a Notion comment the operator denies is recorded as not sent", async t => {
  const home = await dir(t), receipts = outboundReceipts(home); let answer = false;
  const runtime = new PiRuntime({ cwd: home, sessionsDir: path.join(home, "sessions"), skillPaths: [], personaSections: async () => [], approvals: { mode: "manual", tools: [] },
    outboundReceipts: receipts, requestApproval: async () => answer } as any);
  const wrapped: any = await runtime.open("chat-a"), runner = wrapped.session.extensionRunner;
  t.after(() => wrapped.dispose());
  const call = (toolCallId: string) => ({ type: "tool_call", toolName: "mcp__notion__notion_create_comment", toolCallId, input: { page_id: page, markdown: toolCallId } });
  assert.equal((await runner.emitToolCall(call("denied")))?.block, true);
  assert.deepEqual((await receipts.list()).messages.map(row => [row.text, row.status]), [["denied", "not_sent"]]);
  answer = true;
  assert.equal(await runner.emitToolCall(call("approved")), undefined);
  assert.equal((await receipts.list()).messages.find(row => row.text === "approved")!.status, "sending");
});
