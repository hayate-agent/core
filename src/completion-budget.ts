import type { Inbound } from "./types.js";
import type { CompletionAuthorization, CompletionPrompt } from "./completion-check.js";
import { DONE_CONTRACT_POLICY, renderDoneContract } from "./done-contract.js";

/** Includes instructions, JSON escaping and metadata. ceil(UTF16 length / 3.5)
 * <= 16000 is an estimate, NOT an actual model-token guarantee. */
export const COMPLETION_PROMPT_LIMIT = 56000;
export function fitsCompletionPrompt(prompt: unknown): prompt is string {
  return typeof prompt === "string" && prompt.length <= COMPLETION_PROMPT_LIMIT && Buffer.byteLength(prompt, "utf8") <= COMPLETION_PROMPT_LIMIT;
}

const hostPromptFits = fitsCompletionPrompt;

export function prefix(text: string, limit: number): string {
  let end = Math.min(text.length, Math.max(0, limit));
  if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return text.slice(0, end);
}

/** Head and tail of an untrusted tool result with an explicit host omission marker. A result's
 * newest/changed part is often at its end (e.g. a written record in a returned list); a prefix
 * alone made a present fact look absent and drove identical re-read loops. */
export function boundedEvidence(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = (omitted: number) => `\n…[host omitted ${omitted} of ${text.length} chars]…\n`;
  const room = Math.max(0, limit - marker(text.length).length);
  const head = prefix(text, Math.ceil(room * 0.6));
  let start = text.length - (room - head.length);
  if (start > 0 && start < text.length && /[\uDC00-\uDFFF]/.test(text[start]!)) start++;
  const tail = room > head.length ? text.slice(start) : "";
  return `${head}${marker(text.length - head.length - tail.length)}${tail}`;
}

/** Only known tool envelopes are normalized. Old mixed/cut formats remain
 * explicitly incomplete legacy text. IDs are never shortened or invented. */
export function projectObservation(text: string, role: string, limit: number): { text: string; truncated: boolean; totalChars: number } {
  const result = (value: string, truncated: boolean) => ({ text: value, truncated, totalChars: text.length });
  let payload: Record<string, any> | undefined;
  try { payload = JSON.parse(text); } catch { /* Do not repair legacy JSON. */ }
  if (text.length <= limit) {
    const known = payload?.type === "toolCall" || payload?.type === "toolResult" || payload?.type === "assistantBlocks";
    return result(text, known && payload?.truncated === true);
  }
  const tool = (value: Record<string, any>, size: number): object => {
    const call = value.type === "toolCall";
    const ids = call ? [value.id, value.name] : [value.toolCallId, value.toolName];
    if (ids.some(id => typeof id !== "string" || id.length > 256)) return { omitted: true, reason: "invalid-tool-identity" };
    if (call) {
      const args = typeof value.argumentsExcerpt === "string" ? value.argumentsExcerpt : JSON.stringify(value.arguments) ?? "";
      return { type: "toolCall", id: value.id, name: value.name, argumentsExcerpt: prefix(args, size), argumentsTotalChars: value.argumentsTotalChars ?? args.length, truncated: true };
    }
    const content = typeof value.text === "string" ? value.text : "";
    return { type: "toolResult", toolCallId: value.toolCallId, toolName: value.toolName, isError: value.isError === true,
      text: prefix(content, size), totalChars: value.totalChars ?? content.length, truncated: true };
  };
  const render = (size: number): string => {
    if (payload?.type === "toolCall" || payload?.type === "toolResult") return JSON.stringify(tool(payload, size));
    if (payload?.type === "assistantBlocks" && Array.isArray(payload.blocks)) {
      const blocks = payload.blocks.slice(-16).map((block: Record<string, any>) => block?.type === "toolCall" ? tool(block, Math.floor(size / 16))
        : { type: "text", text: prefix(typeof block?.text === "string" ? block.text : "", Math.floor(size / 16)), truncated: true });
      return JSON.stringify({ type: "assistantBlocks", blocks, truncated: true, omittedBlocks: Math.max(0, payload.blocks.length - 16) });
    }
    return JSON.stringify({ source: "legacy-text", incomplete: true, totalChars: text.length, excerpt: prefix(text, size) });
  };
  // The serialized envelope itself, not just its payload, must fit the record cap.
  if (render(0).length > limit) return result(JSON.stringify({ omitted: true, reason: "record-budget" }), true);
  let low = 0, high = Math.min(text.length, limit);
  let accepted = render(0);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2), candidate = render(middle);
    if (candidate.length <= limit) { accepted = candidate; low = middle + 1; } else high = middle - 1;
  }
  return result(accepted, true);
}

/** Lossless authority compaction: wake prompts of external issue trackers may embed the same
 * issue text verbatim several times, raw and JSON-escaped. A later exact repeat
 * of a long line is replaced by a reference to its first, retained occurrence.
 * Nothing unique is removed, nothing is shortened; text without repeats is
 * returned unchanged. */
export function losslessMandate(text: string, minimum = 160): string {
  const seen = new Set<string>();
  // Choose a namespace absent from the original, so operator prose cannot be
  // mistaken for an inserted anchor. Each retained line gets its own identity;
  // a preview alone cannot distinguish rules with the same opening wording.
  let namespace = "mandate-line";
  while (text.includes(namespace)) namespace += "-";
  let nextId = 0;
  let out = text;
  for (const line of text.split("\n")) {
    if (line.length < minimum || seen.has(line)) continue;
    seen.add(line);
    const escaped = JSON.stringify(line).slice(1, -1);
    const forms = escaped === line ? [line] : [line, escaped];
    const first = Math.min(...forms.map(form => out.indexOf(form)).filter(index => index >= 0));
    if (!Number.isFinite(first)) continue;
    const retained = forms.find(form => out.startsWith(form, first))!;
    const ranges: { start: number; length: number }[] = [];
    for (const form of forms) {
      for (let index = out.indexOf(form, first + retained.length); index >= 0; index = out.indexOf(form, index + form.length)) {
        ranges.push({ start: index, length: form.length });
      }
    }
    if (!ranges.length) continue;
    const id = `${namespace}-${++nextId}`;
    const reference = `[exact repeat of the earlier line ${id}]`;
    // Select non-overlapping exact occurrences before changing any offsets.
    let end = first + retained.length;
    const repeats = ranges.sort((a, b) => a.start - b.start || b.length - a.length).filter(range => {
      if (range.start < end) return false;
      end = range.start + range.length; return true;
    });
    for (const range of repeats.reverse()) out = out.slice(0, range.start) + reference + out.slice(range.start + range.length);
    out = out.slice(0, first) + `[${id}]` + out.slice(first);
  }
  return out;
}

/** Host facts for relative operator times. Each operator message's relative times
 * ("tonight after 18:00") refer to that message's OWN local date in the agent's configured
 * timezone; only messages with a valid host timestamp get one, others stay unresolved. */
export function hostTimeContext(input: Inbound, authorization: CompletionAuthorization, clock: number): string {
  const zone = authorization.timezone;
  if (!zone) return "";
  let formatter: Intl.DateTimeFormat | undefined;
  const local = (ms: unknown) => {
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms <= 0) return undefined;
    try {
      formatter ??= new Intl.DateTimeFormat("en-CA", { timeZone: zone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      return formatter.format(ms).replace(/,/g, "");
    } catch { return undefined; }
  };
  const now = local(clock);
  if (!now) return "";
  const stamps: string[] = [];
  const add = (label: string, ms: unknown) => { const value = local(ms); if (value && stamps.length < 24) stamps.push(`${label}: ${value}`); };
  add("original task", input.completionAnchor?.operatorSentAt); // never a fallback/synthetic receivedAt
  // Later messages' ledger times are enrollment times, not ingress: never listed (stay unresolved).
  if (!stamps.length) return "";
  return `\nHOST TIME FACTS (trusted host data): agent timezone ${JSON.stringify(zone)}; now local ${now}; operator message local send times — ${stamps.join("; ")}. A relative time without explicit date or timezone ("today", "tonight after 18:00", "tomorrow morning") in one of these messages refers to the agent timezone and to THAT message's own local date listed here; resolving it this way is not guessing, so do not return uncertain merely to confirm that date or timezone. Messages without a listed time stay unresolved. The resolved time remains a binding restriction: no work it gates may start before it; this fact grants no permission and no earlier start.`;
}

/** One existing collector; immutable projection only. Each candidate is fully
 * rendered and measured. No final-string slicing and no model-selected evidence. */
export function renderCompletionPrompt(strategy: CompletionPrompt, input: Inbound, reply: string,
  authorization: CompletionAuthorization, now: () => number, maximumBytes = COMPLETION_PROMPT_LIMIT): string | undefined {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1024 || maximumBytes > COMPLETION_PROMPT_LIMIT) return undefined;
  const fitsCompletionPrompt = (value: unknown): value is string => hostPromptFits(value) && Buffer.byteLength(value, "utf8") <= maximumBytes;
  const clock = now();
  const time = hostTimeContext(input, authorization, clock);
  const render = (value: Inbound, response: string) => `${input.doneContract ? renderDoneContract(input.doneContract) : DONE_CONTRACT_POLICY}\n` + strategy(value, response, authorization, () => clock) + time;
  const full = render(input, reply);
  if (fitsCompletionPrompt(full)) return full;
  const resolved = input.completionContext?.resolved;
  const selected = resolved?.ingress.find(entry => entry.id === resolved.taskId);
  const projected: Inbound = { ...input, text: "[request omitted: exact authorization retained]", completionContext: {
    ...(resolved ? { resolved: { ...resolved, ingress: selected ? [selected] : [], observations: [], incomplete: true,
      omittedObservations: resolved.observations.length } } : {}), recent: [], tasks: [],
  } };
  // Reserve exact operator order constraints before any optional evidence.
  const requiredOrder = input.completionContext?.retained?.order;
  if (requiredOrder) projected.completionContext!.retained = { original: "", technical: input.completionContext!.retained!.technical, order: requiredOrder };
  let response = "[reply omitted: prompt budget]";
  let accepted = render(projected, response);
  if (!fitsCompletionPrompt(accepted)) return undefined;
  // Fit a payload using the real renderer. Every attempted candidate is bounded
  // by existing entry counts and logarithmic payload search, including plugins.
  const fit = (maximum: number, apply: (size: number) => void): boolean => {
    let low = 0, high = maximum, best = -1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2); apply(middle);
      const candidate = render(projected, response);
      if (fitsCompletionPrompt(candidate)) { best = middle; accepted = candidate; low = middle + 1; } else high = middle - 1;
    }
    if (best < 0) return false;
    apply(best); return true;
  };
  // The exact current settled report is the primary assessment evidence. Fit
  // it before redundant retained history; otherwise every correction loses the
  // same suffix and the judge repeatedly asks the worker to reproduce it.
  const initialResponse = response;
  if (!fit(Math.min(reply.length, maximumBytes), size => {
    response = size >= reply.length ? reply : (size < 100 ? prefix(reply, size) : boundedEvidence(reply, size)) + '\n[reply truncated]';
  })) response = initialResponse;
  // Task-bound state survives the budget fallback before transcript evidence:
  // original mandate, saved next/technical state, worker outcomes, then recent
  // messages (newest first). Shortened sections are named in `truncated`.
  const retained = input.completionContext?.retained;
  const kept = retained && { original: "", technical: retained.technical, ...(retained.order ? { order: retained.order } : {}), ...(retained.runtime ? { runtime: retained.runtime } : {}), truncated: [] as string[],
    ...(retained.savedNext !== undefined ? { savedNext: "" } : {}),
    ...(retained.priorReply !== undefined ? { priorReply: "" } : {}),
    ...(retained.parentReconciliation !== undefined ? { parentReconciliation: "" } : {}),
    recentMessages: [] as NonNullable<typeof retained.recentMessages>,
    laterResultsSameConversation: undefined as NonNullable<typeof retained>["laterResultsSameConversation"],
    ...(retained.workers ? { workers: { ...retained.workers, items: [] as typeof retained.workers.items } } : {}) };
  if (retained && kept) {
    projected.completionContext!.retained = kept;
    // The projected prompt already reserved the complete order before fitting the reply.
    // If even empty optional fields no longer fit, keep that exact order and reply.
    if (kept.order && !fitsCompletionPrompt(render(projected, response))) return accepted;
    const mark = (section: string) => { if (!kept.truncated.includes(section)) kept.truncated.push(section); };
    if (!fit(retained.original.length, size => { kept.original = prefix(retained.original, size); })) kept.original = "";
    if (kept.original.length < retained.original.length) mark("original");
    if (retained.savedNext !== undefined) {
      if (!fit(retained.savedNext.length, size => { kept.savedNext = prefix(retained.savedNext!, size); })) kept.savedNext = "";
      if (kept.savedNext!.length < retained.savedNext.length) mark("savedNext");
    }
    if (retained.parentReconciliation !== undefined) {
      if (!fit(retained.parentReconciliation.length, size => { kept.parentReconciliation = prefix(retained.parentReconciliation!, size); })) kept.parentReconciliation = "";
      if (kept.parentReconciliation!.length < retained.parentReconciliation.length) mark("parentReconciliation");
    }
    for (const item of retained.workers?.items ?? []) {
      const { result, ...meta } = item;
      const record: typeof item = { ...meta };
      kept.workers!.items.push(record);
      if (result === undefined) { if (!fitsCompletionPrompt(render(projected, response))) { kept.workers!.items.pop(); kept.workers!.omitted++; mark("workers"); } continue; }
      if (!fit(Math.min(1000, result.length), size => { record.result = prefix(result, size); if (size < result.length) record.truncated = true; else delete record.truncated; })) {
        kept.workers!.items.pop(); kept.workers!.omitted++; mark("workers");
      } else if (record.truncated) mark("workers");
    }
    // Later sibling results (newest first): optional evidence, shortened or omitted to fit.
    for (const item of [...retained.laterResultsSameConversation ?? []].reverse()) {
      const record: typeof item = { at: item.at, text: "" };
      const list = kept.laterResultsSameConversation ??= [];
      list.unshift(record);
      if (!fit(Math.min(1000, item.text.length), size => { record.text = prefix(item.text, size); if (size < item.text.length || item.truncated) record.truncated = true; else delete record.truncated; })) {
        list.shift(); if (!list.length) delete kept.laterResultsSameConversation; mark("laterResults");
      } else if (record.truncated) mark("laterResults");
    }
    for (const message of [...retained.recentMessages ?? []].reverse()) {
      const record: typeof message = { role: message.role, text: "" };
      kept.recentMessages.unshift(record);
      const total = message.totalChars ?? message.text.length;
      if (!fit(Math.min(1000, message.text.length), size => { record.text = prefix(message.text, size);
        if (size < message.text.length || message.truncated) { record.truncated = true; record.totalChars = total; } else { delete record.truncated; delete record.totalChars; } })) {
        kept.recentMessages.shift(); mark("recentMessages");
      } else if (record.truncated) mark("recentMessages");
    }
    if (retained.priorReply !== undefined) {
      const prior = retained.priorReply;
      if (!fit(Math.min(1500, prior.length), size => { kept.priorReply = prefix(prior, size); })) kept.priorReply = "";
      if (kept.priorReply!.length < prior.length) mark("priorReply");
    }
  }
  // Step assessments carry their evidence in tools, not resolved.observations.
  // Keep the newest complete call/result pairs in order. Never splice a result
  // or truncate the authority to make a receipt fit.
  const tools = input.completionContext?.tools;
  if (tools?.length) {
    const context = projected.completionContext!;
    const truncated = context.retained?.truncated;
    truncated?.push("tools");
    if (!fit(tools.length, count => {
      context.tools = tools.slice(tools.length - count);
    })) {
      delete context.tools;
      truncated?.pop();
    } else if (context.tools?.length === tools.length) truncated?.pop();
  }
  // Add current-branch and archive evidence after the settled report.
  const target = projected.completionContext?.resolved;
  const addObservations = (source: "current" | "archive") => {
    if (!resolved || !target) return;
    for (const observation of [...resolved.observations].reverse().filter(entry => (entry.source ?? "archive") === source)) {
      const record = { ...observation };
      target.observations.unshift(record); target.omittedObservations!--;
      if (!fit(Math.min(8000, observation.text.length), size => {
        const projection = projectObservation(observation.text, observation.role, size);
        Object.assign(record, projection, { totalChars: observation.totalChars ?? projection.totalChars, truncated: observation.truncated || projection.truncated });
      })) { target.observations.shift(); target.omittedObservations!++; }
    }
  };
  addObservations("current");
  addObservations("archive");
  if (resolved && target) {
    for (const entry of [...resolved.ingress].reverse()) {
      if (entry === selected) continue;
      target.ingress.push(entry);
      const candidate = render(projected, response);
      if (fitsCompletionPrompt(candidate)) accepted = candidate; else target.ingress.pop();
    }
    // Restore the original mechanical ordering after priority selection.
    target.observations.sort((a, b) => resolved.observations.indexOf(resolved.observations.find(entry => entry.digest === a.digest)!) - resolved.observations.indexOf(resolved.observations.find(entry => entry.digest === b.digest)!));
    target.ingress.sort((a, b) => resolved.ingress.indexOf(a) - resolved.ingress.indexOf(b));
    target.incomplete = resolved.incomplete || !!target.omittedObservations || target.observations.some(entry => entry.truncated) || target.ingress.length !== resolved.ingress.length;
  } else if (input.completionContext) {
    // Legacy host contexts still get bounded latest fallback evidence.
    for (const entry of [...input.completionContext.recent].reverse().slice(0, 8)) {
      projected.completionContext!.recent.unshift({ ...entry, text: "" });
      if (!fit(Math.min(2000, entry.text.length), size => { projected.completionContext!.recent[0].text = prefix(entry.text, size); })) projected.completionContext!.recent.shift();
    }
  }
  const final = render(projected, response);
  return fitsCompletionPrompt(final) ? final : fitsCompletionPrompt(accepted) ? accepted : undefined;
}
