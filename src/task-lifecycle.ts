import { createHash, randomUUID } from "node:crypto";

/** Core authority, independent of conversation history and execution strategy. */
export interface TaskRef { id: string; generation: number }
export type TodoKind = "memory-research" | "skill-research" | "source-research" | "internet-research" | "work" | "verification" | "skill-check" | "skill-change" | "delivery";
export interface TaskTodo {
  id: string; title: string; kind: TodoKind;
  status: "open" | "running" | "waiting" | "done" | "omitted";
  sourceId: string; outcome?: string;
}
export interface TaskReceipt {
  id: string; kind: "created" | "legacy-held" | "operator-close" | "operator-reopen" | "clarification" | "outcome" | "inactivity" | "scheduled-silence" | "evidence-close" | "agent-steer" | "agent-close";
  at: number; sourceId: string; generation: number; revision: number; digest: string; reason?: string;
}
export interface AssignmentBinding {
  event: number; task: string; input: string; expiresAt?: number;
  requirement?: { capability: 'forgejo.review'; account: string; repository: string };
}
export function validAssignment(a: AssignmentBinding): boolean {
  const r = a?.requirement;
  return !!a && Number.isSafeInteger(a.event) && a.event > 0 && typeof a.task === 'string' &&
    /^task\.[A-Za-z0-9_-]{1,48}\.[A-Za-z0-9_-]{48}$/.test(a.task) && typeof a.input === 'string' &&
    /^plugin:workspaces:[A-Za-z0-9_-]{1,160}:[a-f0-9-]{36}$/.test(a.input) &&
    (a.expiresAt === undefined || Number.isSafeInteger(a.expiresAt)) &&
    (r === undefined || !!r && r.capability === 'forgejo.review' && typeof r.account === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(r.account) &&
      typeof r.repository === 'string' && /^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(r.repository));
}
export interface CoreTask {
  assignment?: AssignmentBinding & { generation: number; revoked?: true };
  id: string; generation: number; revision: number;
  operatorStatus: "open" | "done" | "unresolved";
  original: string;
  /** `seq`: book-wide monotonic ingress order (clock-independent); absent on legacy sources. */
  derivedFrom?: TaskRef;
  sources: Array<{ id: string; text: string; at: number; kind: "operator" | "schedule" | "derived"; seq?: number }>;
  lastOperatorAt: number; createdAt: number;
  /** Explicit schedules never expire just because nobody mentions them in chat. */
  scheduled: boolean;
  /** Operator explicitly started an independently controlled background job. */
  backgroundJob?: true;
  technical: { state: "unknown" | "open" | "running" | "waiting" | "blocked" | "completed" | "failed"; evidence?: string };
  plan?: TaskTodo[];
  /** Advisory proposal rejected after execution; retained beyond turn acknowledgement. */
  rejectedPlan?: { eventId: string; plan: TaskTodo[]; reason: string };
  receipts: TaskReceipt[];
  receiptArchive?: { head: string; count: number };
}
export interface TaskBinding { sessionKey: string; taskId: string; ref: TaskRef }
export interface TaskBook { tasks: CoreTask[]; bindings: TaskBinding[]; /** Last issued source seq. */ sourceSeq?: number }
/** A durable acceptance-time reservation keeps ingress order even when enrollment is delayed
 * (handoff, restart); otherwise the next sequence is issued now. */
function nextSourceSeq(book: TaskBook, reserved?: number): number {
  if (reserved !== undefined && Number.isSafeInteger(reserved) && reserved >= 1) {
    book.sourceSeq = Math.max(book.sourceSeq ?? 0, reserved); return reserved;
  }
  const legacyMax = Math.max(0, ...book.tasks.flatMap(t => t.sources.map(s => s.seq ?? 0)));
  book.sourceSeq = Math.max(book.sourceSeq ?? 0, legacyMax) + 1;
  return book.sourceSeq;
}
export interface TaskOutcome {
  ref: TaskRef; expectedRevision: number; eventId: string;
  technical: CoreTask["technical"];
  /** Proposals are committed only with a settled turn; authority remains host-owned. */
  plan?: TaskTodo[];
}
const kinds: TodoKind[] = ["memory-research", "skill-research", "source-research", "internet-research", "work", "verification", "skill-check", "skill-change", "delivery"];
const nonempty = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max;
export const taskDigest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function validTaskRef(value: unknown): value is TaskRef {
  const r = value as TaskRef;
  return !!r && nonempty(r.id, 160) && Number.isSafeInteger(r.generation) && r.generation > 0;
}
export function validateTaskBook(book: TaskBook): void {
  if (!book || !Array.isArray(book.tasks) || !Array.isArray(book.bindings)) throw Error("Invalid task book");
  const ids = new Set<string>();
  for (const t of book.tasks) {
    if (!validTaskRef(t) || ids.has(t.id) || !Number.isSafeInteger(t.revision) || t.revision < 1 ||
        !["open", "done", "unresolved"].includes(t.operatorStatus) || !nonempty(t.original, 16 * 1024 * 1024) ||
        !Number.isSafeInteger(t.createdAt) || !Number.isSafeInteger(t.lastOperatorAt) || typeof t.scheduled !== "boolean" ||
        !Array.isArray(t.sources) || !t.sources.length || t.sources.length > 64 ||
        t.sources.some(s => !nonempty(s.id, 256) || !nonempty(s.text, 16 * 1024 * 1024) || !Number.isSafeInteger(s.at) || !["operator", "schedule", "derived"].includes(s.kind) ||
          s.seq !== undefined && (!Number.isSafeInteger(s.seq) || s.seq < 1)) ||
        !t.technical || !["unknown", "open", "running", "waiting", "blocked", "completed", "failed"].includes(t.technical.state) ||
        t.technical.evidence !== undefined && !nonempty(t.technical.evidence, 8000) ||
        !Array.isArray(t.receipts) || !t.receipts.length || t.receipts.length > 512 ||
        new Set(t.receipts.map(r => r.id)).size !== t.receipts.length ||
        t.receipts.some(r => !nonempty(r.id, 256) || !nonempty(r.sourceId, 256) || !Number.isSafeInteger(r.at) ||
          !Number.isSafeInteger(r.generation) || r.generation < 1 || r.generation > t.generation ||
          !Number.isSafeInteger(r.revision) || r.revision < 1 || r.revision > t.revision || !/^[a-f0-9]{64}$/.test(r.digest) || r.reason !== undefined && !nonempty(r.reason, 8000) ||
          !["created", "legacy-held", "operator-close", "operator-reopen", "clarification", "outcome", "inactivity", "scheduled-silence", "evidence-close", "agent-steer", "agent-close"].includes(r.kind))) throw Error("Invalid core task");
    if (t.assignment !== undefined && (!validAssignment(t.assignment) || !Number.isSafeInteger(t.assignment.generation) ||
        t.assignment.generation < 1 || t.assignment.generation > t.generation || (t.assignment.revoked !== undefined && t.assignment.revoked !== true))) throw Error('Invalid assignment binding');
    if (t.receiptArchive && (!/^[a-f0-9]{64}$/.test(t.receiptArchive.head) || !Number.isSafeInteger(t.receiptArchive.count) || t.receiptArchive.count < 1)) throw Error("Invalid task receipt archive");
    ids.add(t.id); if (t.plan) validatePlan(t, t.plan);
  }
  const byId = new Map(book.tasks.map(task => [task.id, task]));
  for (const t of book.tasks) {
    if (t.derivedFrom !== undefined || t.sources[0].kind === 'derived') {
      if (!validTaskRef(t.derivedFrom) || !t.backgroundJob || t.sources[0].kind !== 'derived' || t.id === t.derivedFrom.id ||
          (byId.get(t.derivedFrom.id)?.generation ?? 0) < t.derivedFrom.generation) throw Error('Invalid derived job ancestry');
    }
  }
  const bindings = new Set<string>();
  for (const b of book.bindings) {
    const key = JSON.stringify([b.sessionKey, b.taskId]);
    if (!nonempty(b.sessionKey, 512) || !nonempty(b.taskId, 256) || !validTaskRef(b.ref) ||
        (!byId.has(b.ref.id) || byId.get(b.ref.id)!.generation < b.ref.generation) || bindings.has(key)) throw Error("Invalid task binding");
    bindings.add(key);
  }
}
export class TaskPlanError extends Error {}

const settled = (t: TaskTodo) => t.status === "done" || t.status === "omitted";
const quoteId = (id: unknown) => JSON.stringify(typeof id === "string" ? id.slice(0, 100) : id);

/** Settled todos are immutable ledger entries. A proposal may omit them: they are
 * carried over unchanged at their previous position, so an update only has to
 * name the todos it actually changes or adds. Unfinished todos must still be
 * present, because dropping them would silently discard an obligation. */
export function mergePlanUpdate(task: CoreTask, plan: TaskTodo[]): TaskTodo[] {
  const merged = withSettledTodos(task, plan);
  validatePlanUpdate(task, merged);
  return merged;
}
/** Pure carry-over of omitted settled todos, without validation (for review context). */
export function withSettledTodos(task: CoreTask, plan: TaskTodo[]): TaskTodo[] {
  if (!Array.isArray(plan)) throw new TaskPlanError("Invalid task plan: plan must be an array of todos");
  const merged = [...plan];
  const prior = task.plan ?? [];
  prior.forEach((todo, index) => {
    if (!settled(todo) || merged.some(t => t?.id === todo.id)) return;
    // Insert after the nearest earlier prior todo already present in the result.
    let at = 0;
    for (let i = index - 1; i >= 0; i--) {
      const pos = merged.findIndex(t => t?.id === prior[i].id);
      if (pos >= 0) { at = pos + 1; break; }
    }
    merged.splice(at, 0, structuredClone(todo));
  });
  return merged;
}

/** Validate at proposal time as well as settlement; never compare object key order.
 * Every rejection names the affected todo and the exact rule it violates. */
export function validatePlanUpdate(task: CoreTask, plan: TaskTodo[]): void {
  validatePlan(task, plan);
  for (const prior of task.plan ?? []) {
    const next = plan.find(t => t.id === prior.id);
    const id = quoteId(prior.id);
    if (!next) throw new TaskPlanError(`Todo ${id} is missing: unfinished todos cannot be removed; settle it as done/omitted with an outcome instead`);
    if (next.kind !== prior.kind) throw new TaskPlanError(`Todo ${id}: kind cannot change (stored ${quoteId(prior.kind)}, proposed ${quoteId(next.kind)})`);
    if (next.sourceId !== prior.sourceId) throw new TaskPlanError(`Todo ${id}: sourceId cannot change (stored ${quoteId(prior.sourceId)})`);
    if (settled(prior)) {
      const changed = (["title", "status", "outcome"] as const).filter(field => next[field] !== prior[field]);
      if (changed.length) throw new TaskPlanError(`Todo ${id} is already settled as ${prior.status}; its ${changed.join("/")} cannot change` +
        `${changed.includes("status") ? " (settled todos cannot be reopened; add a new todo instead)" : ""}. Omit settled todos or resend them unchanged`);
    } else if (!settled(next) && next.title !== prior.title)
      throw new TaskPlanError(`Todo ${id}: unfinished todos keep their title; settle it with an outcome and add a new todo instead`);
  }
}

function todoProblem(task: CoreTask, t: TaskTodo): string | undefined {
  if (!t || typeof t !== "object") return "is not an object";
  if (!nonempty(t.id, 100)) return "needs a non-empty id (max 100 chars)";
  if (!nonempty(t.title, 500)) return "needs a non-empty title (max 500 chars)";
  if (!kinds.includes(t.kind)) return `has unknown kind ${quoteId(t.kind)}`;
  if (!["open", "running", "waiting", "done", "omitted"].includes(t.status)) return `has unknown status ${quoteId(t.status)}`;
  if (!task.sources.some(s => s.id === t.sourceId)) return `has sourceId ${quoteId(t.sourceId)}, which is not a source of this order (valid: ${task.sources.map(s => quoteId(s.id)).join(", ")})`;
  if (t.outcome !== undefined && !nonempty(t.outcome, 2000)) return "has an empty or over-long outcome (max 2000 chars)";
  if (settled(t) && !t.outcome) return `is ${t.status} but has no outcome; done/omitted todos need their actual outcome or justification`;
  return undefined;
}

export function validatePlan(task: CoreTask, plan: TaskTodo[]): void {
  if (!Array.isArray(plan) || !plan.length) throw new TaskPlanError("Invalid task plan: at least one todo required");
  if (plan.length > 48) throw new TaskPlanError(`Invalid task plan: ${plan.length} todos exceed the limit of 48`);
  const ids = plan.map(t => t?.id);
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate !== undefined) throw new TaskPlanError(`Invalid task plan: duplicate todo id ${quoteId(duplicate)}`);
  for (const [index, t] of plan.entries()) {
    const problem = todoProblem(task, t);
    if (problem) throw new TaskPlanError(`Invalid task plan: todo ${nonempty(t?.id, 100) ? quoteId(t.id) : `#${index + 1}`} ${problem}`);
  }
}
/** A chat's working checklist (Jobs mode: plain chat turns have no stored order). It is the agent's own
 * progress record for the conversation, not authority: no supervisor, no sources. Settled todos stay
 * immutable and are carried over when omitted; unfinished todos may be replaced as the conversation moves on. */
export function mergeChatPlan(prior: TaskTodo[] | undefined, proposed: unknown): TaskTodo[] {
  if (!Array.isArray(proposed)) throw new TaskPlanError("Invalid task plan: plan must be an array of todos");
  const plan = proposed.map(t => t && typeof t === "object" ? { ...t, kind: (t as TaskTodo).kind ?? "work", sourceId: "chat" } as TaskTodo : t as TaskTodo);
  const shell = { sources: [{ id: "chat" }], plan: prior } as unknown as CoreTask;
  const merged = withSettledTodos(shell, plan);
  for (const old of prior ?? []) {
    const next = merged.find(t => t?.id === old.id);
    if (settled(old) && next && (["title", "status", "outcome"] as const).some(f => next[f] !== old[f]))
      throw new TaskPlanError(`Todo ${quoteId(old.id)} is already settled as ${old.status}; omit it or resend it unchanged (add a new todo instead)`);
  }
  // Oldest settled todos give way first when the checklist reaches the limit.
  while (merged.length > 48) { const i = merged.findIndex(settled); if (i < 0) break; merged.splice(i, 1); }
  validatePlan(shell, merged);
  return merged;
}
export function taskFor(book: TaskBook, ref: TaskRef): CoreTask {
  const task = book.tasks.find(t => t.id === ref.id);
  if (!task || task.generation !== ref.generation) throw Error("Task generation is stale or missing");
  return task;
}
export function taskOpen(book: TaskBook, ref: TaskRef): boolean {
  return book.tasks.some(t => t.id === ref.id && t.generation === ref.generation && t.operatorStatus === "open");
}
function receipt(task: CoreTask, id: string, kind: TaskReceipt["kind"], sourceId: string, at: number, digest: string, reason?: string): void {
  if (task.receipts.length >= 512) throw Error("Task receipt limit reached; explicit archival required");
  task.receipts.push({ id, kind, sourceId, at, digest, generation: task.generation, revision: task.revision, ...(reason ? { reason } : {}) });
}
/** Highest issued source sequence of the book (including legacy-recorded sources). */
export function sourceSeqOf(book: TaskBook | undefined): number {
  return book ? Math.max(book.sourceSeq ?? 0, 0, ...book.tasks.flatMap(t => t.sources.map(s => s.seq ?? 0))) : 0;
}
export function enrollTask(book: TaskBook, binding: Omit<TaskBinding, "ref">, original: string, sourceId: string,
  kind: "operator" | "schedule" | "legacy" | "derived", now: number, reservedSeq?: number, backgroundJob?: true, parent?: TaskRef): TaskRef {
  if (kind === 'derived' && (!parent || !backgroundJob || !taskOpen(book, parent) || !book.bindings.some(b => b.sessionKey === binding.sessionKey && b.ref.id === parent.id && b.ref.generation === parent.generation))) throw Error('Open same-conversation parent required');
  const old = book.bindings.find(b => b.sessionKey === binding.sessionKey && b.taskId === binding.taskId);
  if (old) {
    const existing = book.tasks.find(t => t.id === old.ref.id);
    if (existing?.original !== original || existing?.derivedFrom?.id !== parent?.id || existing?.derivedFrom?.generation !== parent?.generation) throw Error("Task original scope conflict");
    return old.ref;
  }
  if (!nonempty(original, 16 * 1024 * 1024) || !nonempty(sourceId, 256)) throw Error("Invalid task ingress");
  const task: CoreTask = { id: randomUUID(), generation: 1, revision: 1, operatorStatus: kind === "legacy" ? "unresolved" : "open",
    original, ...(parent ? { derivedFrom: structuredClone(parent) } : {}), sources: [{ id: sourceId, text: original, at: now, kind: kind === 'derived' ? 'derived' : kind === "schedule" ? "schedule" : "operator", seq: nextSourceSeq(book, kind === "schedule" ? undefined : reservedSeq) }],
    lastOperatorAt: now, createdAt: now, scheduled: kind === "schedule", ...(backgroundJob ? { backgroundJob } : {}), technical: { state: "unknown" }, receipts: [] };
  receipt(task, `create:${sourceId}`, kind === "legacy" ? "legacy-held" : "created", sourceId, now, taskDigest([original, kind, binding]));
  const ref = { id: task.id, generation: 1 }; book.tasks.push(task); book.bindings.push({ ...binding, ref }); return ref;
}
export function operatorTransition(book: TaskBook, ref: TaskRef, expected: number, eventId: string,
  action: "close" | "reopen" | "clarify", text: string, now: number, reservedSeq?: number): TaskRef {
  const task = book.tasks.find(t => t.id === ref.id);
  if (!task || !nonempty(eventId, 256) || !nonempty(text, 8000)) throw Error("Task and authentic operator source required");
  const digest = taskDigest([ref.id, action, text]); // stable across a successful command's revision/generation change
  const old = task.receipts.find(r => r.id === eventId);
  if (old) { if (old.digest !== digest) throw Error("Operator receipt identity conflict"); return { id: task.id, generation: old.generation }; }
  taskFor(book, ref); if (task.revision !== expected) throw Error("Task revision changed; inspect before deciding");
  if (action === "clarify" && task.operatorStatus !== "open") throw Error("Explicit reopen required");
  if (action === "reopen") { task.generation++; task.operatorStatus = "open"; }
  else if (action === "close") task.operatorStatus = "done";
  if (action !== "close") {
    if (task.sources.length >= 64) throw Error("Task source limit reached");
    // The ingress reservation of the operator input that carries the transition, so a delayed
    // clarification or reopen keeps its arrival position against later messages.
    task.sources.push({ id: eventId, text, at: now, kind: "operator", seq: nextSourceSeq(book, reservedSeq) });
  }
  if (action !== "close") task.technical = { state: "open", ...(task.technical.evidence ? { evidence: `Historical outcome before this operator change:\n${task.technical.evidence}`.slice(0, 8000) } : {}) };
  task.revision++; task.lastOperatorAt = now;
  receipt(task, eventId, action === "close" ? "operator-close" : action === "reopen" ? "operator-reopen" : "clarification", eventId, now, digest, text);
  return { id: task.id, generation: task.generation };
}
/** Agent actions on a derived job are not authentic operator input. */
export function agentJobTransition(book: TaskBook, ref: TaskRef, eventId: string, action: "steer" | "close", text: string, now: number): TaskRef {
  const task = book.tasks.find(t => t.id === ref.id);
  if (!task || !task.backgroundJob || !task.derivedFrom || !nonempty(eventId, 256) || !nonempty(text, 8000)) throw Error("Derived job and agent action required");
  const digest = taskDigest([ref.id, `agent-${action}`, text]);
  const old = task.receipts.find(r => r.id === eventId);
  if (old) { if (old.digest !== digest) throw Error("Agent receipt identity conflict"); return { id: task.id, generation: old.generation }; }
  taskFor(book, ref);
  if (task.operatorStatus !== "open") throw Error("This job has ended");
  if (action === "steer") {
    if (task.sources.length >= 64) throw Error("Task source limit reached");
    task.sources.push({ id: eventId, text, at: now, kind: "derived", seq: nextSourceSeq(book) });
  } else task.operatorStatus = "done";
  task.revision++;
  receipt(task, eventId, action === "steer" ? "agent-steer" : "agent-close", eventId, now, digest, text);
  return { id: task.id, generation: task.generation };
}
/** Operator-delegated self-closure (operator decision 2026-11-23): only an independently
 * assessed, evidenced completion of an open, non-scheduled order. Distinct receipt kind so
 * inspection shows who closed it; operator reopen remains available. */
export function evidenceClose(book: TaskBook, ref: TaskRef, expected: number, eventId: string, evidence: string, now: number): boolean {
  const task = book.tasks.find(t => t.id === ref.id);
  if (!task || !nonempty(eventId, 256) || !nonempty(evidence, 8000)) throw Error("Task and evidence required");
  if (task.receipts.some(r => r.id === eventId)) return false;
  if (!taskOpen(book, ref) || task.scheduled || task.revision !== expected) return false;
  task.operatorStatus = "done";
  task.technical = { state: "completed", evidence };
  task.revision++;
  receipt(task, eventId, "evidence-close", eventId, now, taskDigest([ref.id, "evidence-close", evidence]), evidence);
  return true;
}
/** Authentic operator input of the same conversation received after this order's last
 * operator activity. Evidence that may complete, narrow or supersede it — never new scope. */
/** Bounded projection for assessment evidence. Cut messages are marked `truncated` and block closure; omitted older messages carry an explicit
 * marker in the first retained item. The assessor sees the newest bounded input, while the
 * independent operator watermark prevents closure after any unseen new input. */
export function laterOperatorInput(book: TaskBook, sessionKey: string, ref: TaskRef, limit = 64, maxChars = 8000, maxTotal = 8000): Array<{ at: number; text: string; truncated?: true }> {
  const order = book.tasks.find(t => t.id === ref.id);
  if (!order) return [];
  const siblings = new Set(book.bindings.filter(b => b.sessionKey === sessionKey && b.ref.id !== ref.id).map(b => b.ref.id));
  // "Later" by the clock-independent ingress sequence: a sibling operator source issued after
  // this order's newest operator source. Legacy sources without seq fall back to time (>=).
  const ownSeq = Math.max(0, ...order.sources.filter(s => s.kind === "operator").map(s => s.seq ?? 0));
  // Conservative for mixed legacy data: a sequenced sibling source issued after an unsequenced
  // (pre-upgrade) order is always later; two unsequenced sources compare by time (>=).
  const later = (s: CoreTask["sources"][number]) => s.seq !== undefined ? s.seq >= ownSeq : ownSeq === 0 && s.at >= order.lastOperatorAt;
  const all = book.tasks.filter(t => siblings.has(t.id) && !t.scheduled)
    .flatMap(t => t.sources.filter(s => s.kind === "operator" && later(s)))
    .map((s, index) => ({ s, index })).sort((a, b) => (a.s.seq ?? 0) - (b.s.seq ?? 0) || a.s.at - b.s.at || a.index - b.index).map(({ s }) => s);
  // Newest first within the total budget; an older message that no longer fits is omitted.
  const kept: typeof all = []; let total = 0;
  for (const s of [...all].reverse()) {
    const size = Math.min(s.text.length, maxChars, maxTotal);
    if (kept.length >= limit || total + size > maxTotal) break;
    kept.unshift(s); total += size;
  }
  const omitted = kept.length < all.length;
  return kept.map((s, index) => {
    let text = s.text.slice(0, Math.min(maxChars, maxTotal));
    const end = text.length;
    if (end > 0 && end < s.text.length && s.text.charCodeAt(end - 1) >= 0xd800 &&
        s.text.charCodeAt(end - 1) <= 0xdbff && s.text.charCodeAt(end) >= 0xdc00 && s.text.charCodeAt(end) <= 0xdfff) {
      text = text.slice(0, -1);
    }
    return { at: s.at, text: omitted && index === 0 ? `[Older operator messages omitted]\n${text}` : text,
      ...(s.text.length > Math.min(maxChars, maxTotal) ? { truncated: true as const } : {}) };
  });
}
export function commitTaskOutcome(book: TaskBook, update: TaskOutcome, now: number): void {
  const task = book.tasks.find(t => t.id === update.ref.id); if (!task) throw Error("Unknown outcome task");
  const digest = taskDigest(update); const old = task.receipts.find(r => r.id === update.eventId);
  if (old) { if (old.digest !== digest) throw Error("Outcome identity conflict"); return; }
  // Late outcomes remain in the execution/turn ledger, but cannot alter a closed
  // task or a later generation's plan, technical state or operator disposition.
  if (!taskOpen(book, update.ref)) return;
  if (task.revision !== update.expectedRevision) return; // retain turn evidence, never overwrite concurrent operator steering
  if (update.plan) {
    task.plan = structuredClone(mergePlanUpdate(task, update.plan));
    delete task.rejectedPlan;
  }
  task.technical = structuredClone(update.technical);
  if (task.technical.state === "completed" && task.plan?.some(t => !["done", "omitted"].includes(t.status))) task.technical.state = "open";
  task.revision++;
  receipt(task, update.eventId, "outcome", update.eventId, now, digest);
}
export function expireInactiveTasks(book: TaskBook, now: number, inactivityMs: number): string[] {
  if (!Number.isSafeInteger(inactivityMs) || inactivityMs < 60000) throw Error("Explicit inactivity interval required");
  const closed: string[] = [];
  for (const task of book.tasks) if (task.operatorStatus === "open" && !task.scheduled && !task.assignment && now - task.lastOperatorAt >= inactivityMs) {
    task.operatorStatus = "done"; task.revision++;
    receipt(task, `idle:${task.generation}:${task.lastOperatorAt}`, "inactivity", "host-inactivity-policy", now, taskDigest([inactivityMs, task.lastOperatorAt])); closed.push(task.id);
  }
  return closed;
}
/** A background job (never a scheduled occurrence) that the host itself parked as blocked/failed and that nobody has touched for a
 * while is no longer "open work": no execution is planned for it and only an operator decision can move it. Keeping it open makes the
 * Jobs panel list dead work forever (the sweep above only runs when `inactivityMs` is configured, and never for background jobs). */
export const PARKED_JOB_MS = 6 * 3600_000;
/** Technical states that are candidates for the sweep: blocked/failed, jobs that never reported a state ("unknown"/"open"), "completed" jobs
 * nobody closed and "waiting" jobs. The host additionally requires that no live execution and no wait condition exists (runtime idle), so
 * running jobs and jobs that really wait for something ("wartet") are never parked. */
const PARKABLE_TECHNICAL_STATES: ReadonlySet<string> = new Set(["blocked", "failed", "unknown", "open", "completed", "waiting"]);
export function parkableJobIds(book: TaskBook, now: number, parkedMs: number): string[] {
  if (!Number.isSafeInteger(parkedMs) || parkedMs < 60000) throw Error("Explicit parked-job interval required");
  return book.tasks.filter(t => t.operatorStatus === "open" && t.backgroundJob === true && !t.scheduled && !t.assignment &&
    PARKABLE_TECHNICAL_STATES.has(t.technical.state) && now - t.lastOperatorAt >= parkedMs).map(t => t.id);
}
/** Moves the given (re-validated) parked jobs to "unresolved": not completed, evidence and receipts kept, `/orders reopen` restores. */
export function parkJobs(book: TaskBook, ids: ReadonlySet<string>, now: number, parkedMs: number): string[] {
  const parked: string[] = [];
  for (const id of parkableJobIds(book, now, parkedMs)) {
    if (!ids.has(id)) continue;
    const task = book.tasks.find(t => t.id === id)!;
    // A job whose work is finished is simply done; everything else was never resolved. Both keep evidence and stay reopenable.
    const finished = task.technical.state === "completed";
    task.operatorStatus = finished ? "done" : "unresolved"; task.revision++;
    receipt(task, `parked:${task.generation}:${task.lastOperatorAt}`, "inactivity", "host-parked-job-policy", now, taskDigest([id, "parked", task.lastOperatorAt]),
      `Job ${task.technical.state} with no live execution and no operator activity for ${Math.round(parkedMs / 60000)} min; not completed, evidence preserved, /orders reopen restores it`);
    parked.push(id);
  }
  return parked;
}
/** Exact operator-configured retired conversation scope: `channel:name` matches that key and its sub-keys. */
export const RETIRED_SESSION_SCOPE = /^[a-z][a-z0-9_-]{0,63}:[^\s:][^\s]{0,190}$/;
export function retiredSessionMatch(sessionKey: string, scopes: readonly string[]): string | undefined {
  return scopes.find(scope => sessionKey === scope || sessionKey.startsWith(`${scope}:`));
}
/** Open orders bound ONLY to conversations of an operator-retired integration (for example a removed
 * channel plugin): nobody can still answer, continue or close them there, yet every tick re-examines
 * them. Close them as an operator disposition of the configuration owner; the order, its sources,
 * technical evidence and all receipts stay. A later operator reopen remains possible. */
export function retirableTaskIds(book: TaskBook, scopes: readonly string[]): string[] {
  if (!scopes.length) return [];
  const bound = new Map<string, string[]>();
  for (const b of book.bindings) bound.set(b.ref.id, [...bound.get(b.ref.id) ?? [], b.sessionKey]);
  return book.tasks.filter(t => t.operatorStatus === "open" && !!bound.get(t.id)?.length &&
    bound.get(t.id)!.every(key => retiredSessionMatch(key, scopes))).map(t => t.id);
}
export function retireTasks(book: TaskBook, scopes: readonly string[], now: number): string[] {
  const ids = retirableTaskIds(book, scopes), byId = new Map(book.tasks.map(t => [t.id, t]));
  const bound = new Map<string, string>();
  for (const b of book.bindings) if (!bound.has(b.ref.id)) bound.set(b.ref.id, retiredSessionMatch(b.sessionKey, scopes)!);
  for (const id of ids) {
    const task = byId.get(id)!, scope = bound.get(id)!;
    task.operatorStatus = "done"; task.revision++;
    receipt(task, `retired:${task.generation}:${taskDigest(scope).slice(0, 16)}`, "operator-close", "operator-config:taskLifecycle.retiredSessions", now,
      taskDigest([id, "retired", scope]), `Conversation scope ${scope} retired by operator configuration; evidence preserved, /orders reopen restores it`);
  }
  return ids;
}
/** Chat-only mandates stop at the Jobs cutover. Their evidence is retained;
 * neither a scheduled occurrence nor an explicitly admitted job is a chat order. */
export function isChatOrder(task: CoreTask): boolean {
  return !task.scheduled && task.backgroundJob !== true;
}
export function archiveChatOrders(book: TaskBook, now: number): string[] {
  const archived: string[] = [];
  for (const task of book.tasks) {
    if (task.operatorStatus !== "open" || !isChatOrder(task)) continue;
    task.operatorStatus = "unresolved";
    task.revision++;
    receipt(task, `jobs-cutover:${task.generation}`, "operator-close", "operator-config:taskLifecycle.explicitChatJobs", now,
      taskDigest([task.id, "jobs-cutover"]), "Legacy chat order archived without completing or replaying its work");
    archived.push(task.id);
  }
  return archived;
}
export function renderTask(task: CoreTask): string {
  const state = task.operatorStatus === "done" ? "Auftrag erledigt" : task.operatorStatus === "unresolved" ? "Altauftrag: Operatorentscheidung erforderlich" : "Auftrag offen";
  const lines = [`${state} · ${task.id} · Generation ${task.generation}, Revision ${task.revision}`, task.original.slice(0, 800)];
  if (task.plan) for (const todo of task.plan) lines.push(`${({ open: "[ ]", running: "[>]", waiting: "[~]", done: "[x]", omitted: "[-]" } as const)[todo.status]} ${todo.id}: ${todo.title}${todo.status === "omitted" ? ` — ${todo.outcome}` : ""}`);
  lines.push(`Technischer Stand (unabhängig): ${task.technical.state}`); return lines.join("\n");
}
