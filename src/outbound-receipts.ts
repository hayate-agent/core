import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { writeFileDurable, writeFileDurableExclusive } from "./durable.js";

type Row = Record<string, unknown>;
export type OutboundKind = "edit" | "delete" | "reaction" | "comment" | "suggestion" | "invitation";
export interface OutboundAction {
  /** Stable identity of this one action; the same key never creates a second receipt. */
  key: string;
  kind: OutboundKind; session: string; gateway: string; target: string;
  text?: string; messageId?: string; action?: string; emoji?: string; previousEmoji?: string;
  /** The operator ran a command himself; the chat's last message is not the trigger. */
  origin?: "command";
}
export interface OutboundOutcome {
  /** `unchanged`: the wanted state already existed, so nothing was sent. */
  status: "delivered" | "uncertain" | "not_sent" | "unchanged";
  reason?: string; targetLabel?: string;
  /** Verified wording of the message that was edited, deleted or reacted to. */
  original?: string;
}
const kinds = new Set(["edit", "delete", "reaction", "comment", "suggestion", "invitation"]);
const outcomes = new Set(["delivered", "uncertain", "not_sent", "unchanged"]);
const bounded = (value: unknown, max: number): value is string => typeof value === "string" && !!value.trim() && value.length <= max;

/** Private receipts for everything sent in the operator's name. */
export function outboundReceipts(home: string) {
  const directory = path.join(home, "message-receipts");
  const live = new Set<string>();
  const fileOf = (id: string) => path.join(directory, id + ".json");
  const read = async (id: string): Promise<Row | undefined> => {
    try { return JSON.parse(await readFile(fileOf(id), "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  return {
    directory, live,
    /** Durable before the external action runs. `existing` means an earlier attempt may have had an effect. */
    async begin(input: OutboundAction): Promise<{ id: string; existing: boolean }> {
      if (!input || !kinds.has(input.kind) || !bounded(input.key, 2000) || !bounded(input.session, 1000) || !bounded(input.gateway, 100) || !bounded(input.target, 1000) ||
          (input.text !== undefined && (typeof input.text !== "string" || input.text.length > 100_000)) ||
          [input.messageId, input.action, input.emoji, input.previousEmoji].some(value => value !== undefined && !bounded(value, 220))) throw Error("Invalid outbound action");
      const id = createHash("sha256").update(JSON.stringify(["outbound-action", input.kind, input.session, input.key])).digest("hex");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (await read(id)) return { id, existing: true };
      const { kind, session, gateway, target, text, messageId, action, emoji, previousEmoji } = input;
      const receipt = { id, kind, gateway, target, session, text, messageId, action, emoji, previousEmoji,
        ...(input.origin === "command" ? { origin: "command" } : {}), status: "sending", createdAt: Date.now() };
      live.add(id);
      try { await writeFileDurableExclusive(fileOf(id), JSON.stringify(receipt)); }
      catch (error) {
        live.delete(id);
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return { id, existing: true };
        throw error;
      }
      return { id, existing: false };
    },
    /** False when no such receipt exists. A confirmed outcome is never taken back. */
    async settle(id: string, outcome: OutboundOutcome): Promise<boolean> {
      if (!/^[0-9a-f]{64}$/.test(id) || !outcomes.has(outcome?.status)) throw Error("Invalid outbound outcome");
      const row = await read(id);
      live.delete(id);
      if (!row || !kinds.has(row.kind as string)) return false;
      if (row.status === "delivered") return true;
      const { reason: _reason, ...kept } = row;
      await writeFileDurable(fileOf(id), JSON.stringify({ ...kept, status: outcome.status,
        ...(bounded(outcome.reason, 100) ? { reason: outcome.reason } : {}),
        ...(bounded(outcome.targetLabel, 10_000) ? { targetLabel: outcome.targetLabel.trim().slice(0, 200) } : {}),
        ...(bounded(outcome.original, 100_000) ? { original: outcome.original } : {}) }));
      return true;
    },
    // Newest first. A receipt written before the wording was retained has no
    // text; callers must show that gap.
    async list({ before, limit = 100 }: { before?: { createdAt: number; id: string }; limit?: number } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error("Invalid outbound message page");
      let names: string[] = [];
      try { names = (await readdir(directory)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const rows: Row[] = []; let unreadable = 0;
      for (const name of names) {
        try {
          const row = JSON.parse(await readFile(path.join(directory, name), "utf8"));
          if (typeof row?.id !== "string" || !Number.isFinite(row.createdAt)) throw Error("Invalid receipt");
          if (row.status === "unchanged") continue;
          const { fingerprint: _fingerprint, ...rest } = row;
          rows.push({ ...rest, ...(row.status === "sending" && !live.has(row.id) ? { status: "uncertain" } : {}) });
        } catch { unreadable++; }
      }
      const order = (a: Row, b: Row) => (b.createdAt as number) - (a.createdAt as number) || (a.id as string).localeCompare(b.id as string);
      const rest = rows.sort(order).filter(row => !before || order(before, row) < 0);
      return { messages: rest.slice(0, limit), hasOlder: rest.length > limit, total: rows.length, unreadable };
    },
  };
}
export type OutboundReceipts = ReturnType<typeof outboundReceipts>;

const object = (value: unknown): Row | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;

const str = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;
const list = (value: unknown): Row[] => (Array.isArray(value) ? value : []).map(item => object(item) ?? {});
const moment = (value: unknown) => { const at = object(value) ?? {}; return [str(at.dateTime) ?? str(at.date), str(at.timeZone)].filter(Boolean).join(" "); };

/** One calendar entry as other attendees get to see it. */
function calendarEntry(event: Row, summary?: string): string {
  const period = object(event.period);
  return [str(event.summary) ?? summary, period && `${moment(period.start)} – ${moment(period.end)}`, str(event.location), str(event.description),
    list(event.attendees).map(person => str(person.email)).filter(Boolean).join(", ")].filter(Boolean).join("\n");
}

/** Notion calls that reach other people under the operator's account: comments,
 * their edits, deletions and reactions, suggestions and calendar invitations.
 * Undefined for every other tool. The wording is what the tool is called with. */
export function notionAction(tool: string, input: unknown): Omit<OutboundAction, "key" | "session"> | undefined {
  if (!/^mcp(?:__|h_).*notion/i.test(tool)) return undefined;
  const name = tool.replaceAll("-", "_").toLowerCase(), value = object(input) ?? {}, gateway = "notion";
  const comment = str(value.comment_id)?.slice(0, 220);
  if (/update_comment$/.test(name)) return { kind: "edit", gateway, target: "notion", ...(comment ? { messageId: comment } : {}), ...(str(value.markdown) ? { text: value.markdown as string } : {}) };
  if (/delete_comment$/.test(name)) return { kind: "delete", gateway, target: "notion", ...(comment ? { messageId: comment } : {}) };
  if (/set_comment_reaction$/.test(name)) return { kind: "reaction", gateway, target: "notion", ...(comment ? { messageId: comment } : {}),
    action: value.reacted === false ? "remove" : "set", ...(str(value.emoji) ? { emoji: (value.emoji as string).slice(0, 220) } : {}) };
  const calendar = /calendar_(create|update|cancel)_events$/.exec(name)?.[1];
  if (calendar) {
    const entries = list(calendar === "update" ? value.updates : value.events).filter(entry => calendar !== "create" || list(entry.attendees).length);
    if (!entries.length) return undefined; // an entry without attendees reaches nobody else
    const text = entries.map(entry => {
      const summary = str((object(entry.event) ?? entry).eventSummary), rsvp = object(entry.rsvp);
      return rsvp ? [summary, str(rsvp.responseStatus), str(rsvp.comment)].filter(Boolean).join("\n") : calendarEntry(calendar === "update" ? object(entry.update) ?? {} : entry, summary);
    }).filter(Boolean).join("\n\n");
    return { kind: "invitation", gateway, target: "calendar", action: calendar, ...(text ? { text: text.slice(0, 100_000) } : {}) };
  }
  const suggestion = /create_suggested_edit$/.test(name);
  if (!suggestion && !/create_(?:a_)?comment$/.test(name)) return undefined;
  const parent = object(value.parent) ?? {};
  const page = [value.page_id, parent.page_id, parent.block_id, value.block_id, value.discussion_id].find(item => bounded(item, 1000)) as string | undefined;
  const id = /(?:^|[/-])([0-9a-f]{32})(?:[?#]|$)/i.exec((page ?? "").replace(/([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})/i, "$1$2$3$4$5"))?.[1];
  const text = suggestion ? [str(value.comment), str(value.new_text)].filter(Boolean).join("\n\n") : typeof value.markdown === "string" ? value.markdown : (Array.isArray(value.rich_text) ? value.rich_text : []).map(part => {
    const item = object(part), content = object(item?.text)?.content ?? item?.plain_text;
    return typeof content === "string" ? content : JSON.stringify(part);
  }).join("");
  return { kind: suggestion ? "suggestion" : "comment", gateway, target: id ? `https://www.notion.so/${id}` : page ?? "notion", ...(text ? { text } : {}) };
}

/** Only an explicit refusal by Notion proves that nothing took effect. */
export function notionOutcome(content: unknown, isError: boolean): OutboundOutcome {
  let refused = false, failed = isError;
  for (const part of Array.isArray(content) ? content : []) {
    let body: Row | undefined;
    try { body = object(JSON.parse(String(object(part)?.text ?? ""))); } catch { continue; }
    if (body?.object !== "error") continue;
    failed = true;
    if (Number.isInteger(body.status) && (body.status as number) >= 400 && (body.status as number) < 500 && ![408, 409].includes(body.status as number)) refused = true;
  }
  return { status: refused ? "not_sent" : failed ? "uncertain" : "delivered" };
}
