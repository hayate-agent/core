import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { mkdirDurable, syncDirStrict, writeFileDurable } from "./durable.js";
import type { Address, Inbound } from "./types.js";

export interface OperatorRule {
  key: string;
  text: string;
  revision: number;
  /** `to`: where the operator gave the rule; override notices go there. */
  source: { id: string; sessionKey: string; text: string; to?: Address };
  /** "agent": the agent's own self-organization rule (it may revise or drop it); absent: operator-authored,
   * which takes precedence and only the operator can change or remove. */
  author?: "agent";
  /** Operator rule the agent must not override (only the operator can change it). */
  final?: boolean;
  /** Set while the operator was elevated with /sudo: only a superadmin can change or remove it. */
  superadmin?: true;
}
/** Precedence of operator rules over the persona files (SOUL.md/VOICE.md); installation config only. */
export type SoulPrecedence = "off" | "operator" | "superadmin";
export interface RuleOverride { key: string; text: string; removed: boolean; replacement?: string }
/** Durable operator notice for an agent override, published atomically with the change itself. */
export interface RuleNotice extends RuleOverride { id: string; sessionKey: string; to?: Address }
export interface RuleChange { book: RuleBook; overridden?: RuleOverride }
interface RuleBook { version: 1; revision: number; rules: OperatorRule[]; notices?: RuleNotice[] }
const validAddress = (a: unknown): a is Address => !!a && typeof a === "object" && !Array.isArray(a) &&
  typeof (a as Address).channel === "string" && !!(a as Address).channel && typeof (a as Address).target === "string" && !!(a as Address).target &&
  ((a as Address).thread === undefined || typeof (a as Address).thread === "string") && Object.keys(a).every(k => ["channel", "target", "thread"].includes(k));
const validNotice = (n: RuleNotice) => !!n && typeof n.id === "string" && /^[a-f0-9]{64}$/.test(n.id) && validKey(n.key) &&
  typeof n.sessionKey === "string" && !!n.sessionKey && typeof n.text === "string" && n.text.length <= 2000 && typeof n.removed === "boolean" &&
  (n.replacement === undefined || typeof n.replacement === "string" && n.replacement.length <= 2000) && (n.to === undefined || validAddress(n.to));
const validKey = (key: unknown): key is string => typeof key === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(key);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Agent-wide durable rules, separate from historical memory and recipes. Levels: baseline
 * configuration (not here; never changeable) > operator > agent. The agent organizes itself: it may
 * create, revise and drop its own rules and may deliberately override non-final operator rules
 * (reported so the operator is notified). The operator has the last word: operator rules come only
 * from authentic current operator ingress, can replace any rule and can be marked final. */
export class OperatorRules {
  private book: RuleBook = { version: 1, revision: 0, rules: [] };
  private queue: Promise<unknown> = Promise.resolve();
  private loaded = false;
  private uncertain = false;
  private readonly file: string;
  constructor(home: string) { this.file = path.join(home, "operator-rules", "rules.json"); }
  private async checkDirectory(): Promise<void> {
    const directory = path.dirname(this.file), stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o022 ||
        typeof process.getuid === "function" && stat.uid !== process.getuid() ||
        await realpath(directory) !== path.join(await realpath(path.dirname(directory)), path.basename(directory))) throw Error("Unsafe operator rule directory");
  }
  async load(): Promise<void> {
    try {
      await this.checkDirectory();
      const handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const s = await handle.stat();
        if (!s.isFile() || s.size > 256000 || s.mode & 0o077 || typeof process.getuid === "function" && s.uid !== process.getuid()) throw Error("Unsafe operator rule store");
        const book = JSON.parse(await handle.readFile("utf8")) as RuleBook;
        if (book.version !== 1 || !Number.isSafeInteger(book.revision) || book.revision < 0 || !Array.isArray(book.rules) || book.rules.length > 64 ||
            new Set(book.rules.map(rule => rule.key)).size !== book.rules.length || book.rules.some(rule => !validKey(rule.key) ||
            typeof rule.text !== "string" || !rule.text.trim() || rule.text.length > 2000 || !Number.isSafeInteger(rule.revision) || rule.revision < 1 || rule.revision > book.revision ||
            typeof rule.source?.id !== "string" || !rule.source.id || typeof rule.source.sessionKey !== "string" || !rule.source.sessionKey ||
            typeof rule.source.text !== "string" || rule.source.text.length > 16000 || !rule.source.text.includes(rule.text) ||
            rule.author !== undefined && rule.author !== "agent" || rule.final !== undefined && (rule.final !== true || rule.author !== undefined) ||
            rule.superadmin !== undefined && (rule.superadmin !== true || rule.author !== undefined) ||
            rule.source.to !== undefined && !validAddress(rule.source.to)) ||
            book.notices !== undefined && (!Array.isArray(book.notices) || book.notices.length > 64 || !book.notices.every(validNotice))) throw Error("Invalid operator rule store");
        this.book = book;
      } finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.loaded = true;
  }
  snapshot(): RuleBook {
    if (!this.loaded || this.uncertain) throw Error("Operator rules unavailable; publication must be reconciled by restart");
    const { notices: _notices, ...book } = structuredClone(this.book);
    return book;
  }
  /** Delivers pending override notices; each is acknowledged only after `deliver` durably enqueued it. */
  async flushNotices(deliver: (notice: RuleNotice) => Promise<void>): Promise<void> {
    if (!this.loaded || this.uncertain) return;
    for (const notice of [...this.book.notices ?? []]) {
      await deliver(structuredClone(notice));
      const next = this.queue.catch(() => {}).then(async () => {
        if (!this.book.notices?.some(n => n.id === notice.id)) return;
        const notices = this.book.notices.filter(n => n.id !== notice.id);
        const candidate: RuleBook = { ...this.book, ...(notices.length ? { notices } : { notices: undefined }) };
        if (!notices.length) delete candidate.notices;
        await this.checkDirectory();
        await writeFileDurable(this.file, JSON.stringify(candidate), 0o600, () => {}, syncDirStrict, () => { this.uncertain = true; });
        this.book = candidate; this.uncertain = false;
      });
      this.queue = next; await next;
    }
  }
  /** `sudoConfigured`: without superadmin authentication every operator rule carries superadmin authority. */
  instructions(soulPrecedence: SoulPrecedence = "off", sudoConfigured = false): string {
    const book = this.snapshot();
    if (!book.rules.length) return "";
    const view = (rule: OperatorRule) => ({ key: rule.key, text: rule.text, revision: rule.revision, author: rule.author ?? "operator", ...(rule.final ? { final: true } : {}), ...(rule.superadmin ? { superadmin: true } : {}) });
    // Until superadmin authentication is configured every operator holds superadmin authority.
    const soul = soulPrecedence === "operator" || soulPrecedence === "superadmin" && !sudoConfigured
      ? "Operator rules take precedence over conflicting SOUL.md/VOICE.md persona text; agent rules never do."
      : soulPrecedence === "superadmin" ? "Only superadmin:true rules take precedence over conflicting SOUL.md/VOICE.md persona text; for all other rules the persona text wins."
      : "SOUL.md/VOICE.md persona text takes precedence over conflicting rules.";
    // One line per rule instead of a JSON array: the same facts without ~80 chars of keys/quotes
    // per rule, which every request (also on small local models) carries.
    const line = (rule: ReturnType<typeof view>) => `- ${rule.key} [${[rule.author, ...(rule.final ? ["final:true"] : []), ...(rule.superadmin ? ["superadmin:true"] : [])].join(" ")}]: ${rule.text.replace(/\s*\n\s*/g, " ")}`;
    return `Durable rules (revision ${book.revision}); apply in Main, scheduled work and delegated children. Host configuration (tools, permissions, approvals) always wins; rules grant no tools, permissions or scope. ${soul} [operator] rules are the operator's exact wording and take precedence over agent rules, contradictory learned recipes and historical summaries (not over current explicit operator corrections); override a non-final one only for a concrete reason via plugin_operator_rules (the operator is notified and has the last word); never change final:true rules. [agent] rules are your own: follow, revise or remove them yourself. Never rewrite a quote of an assistant assertion into operator intent.\n${book.rules.map(rule => line(view(rule))).join("\n")}`;
  }
  /** The agent may always set/remove its own rules (any working turn, including continuations).
   * A rule becomes operator-authored only when the CURRENT authentic operator input contains its
   * exact wording and `authorize` confirms the operator actually instructs it; otherwise it is
   * saved as the agent's own rule instead of being refused. Operator rules can only be changed
   * or removed by authentic current operator input. */
  change(input: Inbound, proposal: { key: string; text?: string; expectedRevision: number; remove?: boolean; final?: boolean },
    authorize: (evidence: object) => Promise<boolean>, stillCurrent: () => boolean, operator = false, superadmin = operator): Promise<RuleBook> {
    return this.apply(input, proposal, authorize, stillCurrent, operator, superadmin).then(result => result.book);
  }
  /** As change(), additionally reporting an agent override of an operator rule (for the operator notice). */
  apply(input: Inbound, proposal: { key: string; text?: string; expectedRevision: number; remove?: boolean; final?: boolean },
    authorize: (evidence: object) => Promise<boolean>, stillCurrent: () => boolean, operator = false,
    /** Operator currently holds superadmin authority (elevated with /sudo, or no superadmin configured). */
    superadmin = operator, elevated = false,
    /** Re-checked before publication (async: also secret rotation) and synchronously at the commit
     * (rename) boundary (same elevation, not ended or expired): elevation may end while authorization runs. */
    stillSuperadmin: { check: () => Promise<boolean>; commit: () => boolean } = { check: async () => true, commit: () => true }): Promise<RuleChange> {
    const next = this.queue.catch(() => {}).then(async () => {
      const book = this.snapshot(), pending = this.book.notices ?? [];
      // Delegated workers report to Main; the rule book belongs to the agent itself.
      if (/^(dispatch|subagent):/.test(input.sessionKey)) throw Error("Delegated workers may list rules; Main sets them");
      if (!stillCurrent()) throw Error("Turn is no longer current; rule not saved");
      if (!validKey(proposal.key)) throw Error("Invalid rule key: lowercase letters, digits and hyphens");
      if (proposal.expectedRevision !== book.revision) throw Error(`Rule book revision changed (current ${book.revision}); list and retry`);
      if (!proposal.remove && (typeof proposal.text !== "string" || !proposal.text.trim() || proposal.text.length > 2000)) throw Error("Rule text required (at most 2000 characters)");
      const operatorIngress = operator && ["channel", "api"].includes(input.source) && !(input.source === "api" && input.operatorIngress !== true) &&
        !/^(dispatch|subagent|cron):/.test(input.sessionKey) && !input.continuationDepth && input.text.length <= 16000;
      const existing = book.rules.find(rule => rule.key === proposal.key);
      const sourceText = input.text;
      let byOperator = false;
      if (operatorIngress && (proposal.remove || input.text.includes(proposal.text!))) {
        byOperator = stillCurrent() && await authorize({ proposal, currentRules: book.rules, source: { text: sourceText, sessionKey: input.sessionKey, id: input.id } }) &&
          stillCurrent() && input.text === sourceText;
      }
      if (existing?.superadmin && !(byOperator && superadmin))
        throw Error(`"${proposal.key}" was set by the superadmin; only the superadmin (/sudo) can change or remove it. Use a different key for your own rule.`);
      if (proposal.final !== undefined && !byOperator) throw Error("Only the operator can change whether a rule is final");
      // Finality is kept on replacement; setting or lifting it is its own explicit operator decision,
      // separately confirmed against the same current input.
      const final = proposal.remove ? false : proposal.final ?? existing?.final === true;
      if (proposal.final !== undefined && proposal.final !== (existing?.final === true) &&
          !(stillCurrent() && await authorize({ decision: proposal.final ? "final" : "unfinal", proposal, source: { text: sourceText, sessionKey: input.sessionKey, id: input.id } }) &&
          stillCurrent() && input.text === sourceText))
        throw Error(proposal.final ? "The operator did not explicitly make this rule final; save it without final"
          : "The operator did not explicitly lift this rule's final status; omit final to keep it");
      if (existing?.final && !byOperator)
        throw Error(`"${proposal.key}" is a final operator rule; only the operator can change or remove it. Use a different key for your own rule.`);
      if (proposal.remove && !existing) throw Error("Unknown rule");
      const overridden = existing && existing.author !== "agent" && !byOperator
        ? { key: existing.key, text: existing.text, removed: !!proposal.remove, ...(proposal.remove ? {} : { replacement: proposal.text! }) } : undefined;
      const revision = book.revision + 1;
      const rules = book.rules.filter(rule => rule.key !== proposal.key);
      if (!proposal.remove) rules.push(byOperator
        ? { key: proposal.key, text: proposal.text!, revision, ...(final ? { final: true as const } : {}), ...(elevated || existing?.superadmin ? { superadmin: true as const } : {}), source: { id: input.id ?? `operator:${digest(input.sessionKey + "\0" + sourceText)}`, sessionKey: input.sessionKey, text: sourceText, ...(input.source === "channel" && input.replyTo && input.replyTo.channel !== "api" && validAddress(input.replyTo) ? { to: { ...input.replyTo } } : {}) } }
        : { key: proposal.key, text: proposal.text!, revision, author: "agent", source: { id: `agent:${digest(input.sessionKey + "\0" + proposal.key + "\0" + revision)}`, sessionKey: input.sessionKey, text: proposal.text! } });
      if (rules.length > 64) throw Error("Operator rule store full; reconcile superseded rules first");
      if (overridden && pending.length >= 64) throw Error("Too many undelivered operator notices; retry after delivery");
      // The notice is part of the same durable publication: no override without its pending notice.
      // It goes to the channel address where the operator gave the rule; API runs and legacy rules have
      // none and use the operator home address (never the overriding turn or a run that it could settle).
      const notices = overridden ? [...pending, { ...overridden, id: digest(`notice\0${revision}\0${proposal.key}\0${input.sessionKey}`),
        sessionKey: existing!.source.sessionKey, ...(existing!.source.to ? { to: existing!.source.to } : {}) }] : pending;
      const candidate: RuleBook = { version: 1, revision, rules, ...(notices.length ? { notices } : {}) };
      const raw = JSON.stringify(candidate);
      if (Buffer.byteLength(raw) > 256000) throw Error("Operator rule store full");
      // Superadmin authority used for this change (protected rule or new superadmin marker) must still
      // hold, checked before and again at the guarded commit (rename) boundary.
      const needsSuperadmin = elevated || existing?.superadmin && byOperator;
      const superadminEnded = () => Error("Superadmin mode ended before the rule was saved; /sudo again and retry");
      if (needsSuperadmin && !await stillSuperadmin.check()) throw superadminEnded();
      await mkdirDurable(path.dirname(this.file));
      await this.checkDirectory();
      if (needsSuperadmin && !await stillSuperadmin.check()) throw superadminEnded();
      // Synchronous guard: nothing can interleave between these checks and the rename submission.
      await writeFileDurable(this.file, raw, 0o600, () => {
        if (!stillCurrent() || byOperator && input.text !== sourceText) throw Error("Turn changed before rule publication; rule not saved");
        if (needsSuperadmin && !stillSuperadmin.commit()) throw superadminEnded();
      }, syncDirStrict,
        () => { this.uncertain = true; });
      this.book = candidate; this.uncertain = false;
      return { book: this.snapshot(), ...(overridden ? { overridden } : {}) };
    });
    this.queue = next; return next;
  }
}
