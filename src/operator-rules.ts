import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { mkdirDurable, syncDirStrict, writeFileDurable } from "./durable.js";
import type { Inbound } from "./types.js";

export interface OperatorRule {
  key: string;
  text: string;
  revision: number;
  source: { id: string; sessionKey: string; text: string };
  /** "agent": the agent's own self-organization rule (it may revise or drop it); absent: operator-authored,
   * which takes precedence and only the operator can change or remove. */
  author?: "agent";
}
interface RuleBook { version: 1; revision: number; rules: OperatorRule[] }
const validKey = (key: unknown): key is string => typeof key === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(key);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Agent-wide durable rules, separate from historical memory and recipes. The agent organizes
 * itself: it may create, revise and drop its OWN rules at any time. Operator rules (exact wording
 * from authentic current operator ingress) take precedence; the operator can override or remove
 * any rule, the agent can never change an operator rule. */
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
            rule.author !== undefined && rule.author !== "agent")) throw Error("Invalid operator rule store");
        this.book = book;
      } finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.loaded = true;
  }
  snapshot(): RuleBook {
    if (!this.loaded || this.uncertain) throw Error("Operator rules unavailable; publication must be reconciled by restart");
    return structuredClone(this.book);
  }
  instructions(): string {
    const book = this.snapshot();
    if (!book.rules.length) return "";
    const view = (rule: OperatorRule) => ({ key: rule.key, text: rule.text, revision: rule.revision, author: rule.author ?? "operator", source: { id: rule.source.id, sessionKey: rule.source.sessionKey } });
    return `Durable rules (host-retained, revision ${book.revision}). Apply in Main, scheduled work and delegated children. author "operator": the operator's exact wording; it takes precedence over agent rules, contradictory learned recipes and historical summaries (not over current explicit operator corrections or higher-priority restrictions) and only the operator can change it. author "agent": your own self-organization rules; follow them, and revise or remove them yourself (plugin_operator_rules) when they are wrong or outdated. Rules grant no tools, permissions or task scope. Never rewrite a quote of an assistant assertion into operator intent.\n${JSON.stringify(book.rules.map(view))}`;
  }
  /** The agent may always set/remove its own rules (any working turn, including continuations).
   * A rule becomes operator-authored only when the CURRENT authentic operator input contains its
   * exact wording and `authorize` confirms the operator actually instructs it; otherwise it is
   * saved as the agent's own rule instead of being refused. Operator rules can only be changed
   * or removed by authentic current operator input. */
  change(input: Inbound, proposal: { key: string; text?: string; expectedRevision: number; remove?: boolean },
    authorize: (evidence: object) => Promise<boolean>, stillCurrent: () => boolean, operator = false): Promise<RuleBook> {
    const next = this.queue.catch(() => {}).then(async () => {
      const book = this.snapshot();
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
      if (existing && existing.author !== "agent" && !byOperator)
        throw Error(`"${proposal.key}" is an operator rule; only the operator can change or remove it. Use a different key for your own rule.`);
      if (proposal.remove && !existing) throw Error("Unknown rule");
      const revision = book.revision + 1;
      const rules = book.rules.filter(rule => rule.key !== proposal.key);
      if (!proposal.remove) rules.push(byOperator
        ? { key: proposal.key, text: proposal.text!, revision, source: { id: input.id ?? `operator:${digest(input.sessionKey + "\0" + sourceText)}`, sessionKey: input.sessionKey, text: sourceText } }
        : { key: proposal.key, text: proposal.text!, revision, author: "agent", source: { id: `agent:${digest(input.sessionKey + "\0" + proposal.key + "\0" + revision)}`, sessionKey: input.sessionKey, text: proposal.text! } });
      if (rules.length > 64) throw Error("Operator rule store full; reconcile superseded rules first");
      const candidate: RuleBook = { version: 1, revision, rules };
      const raw = JSON.stringify(candidate);
      if (Buffer.byteLength(raw) > 256000) throw Error("Operator rule store full");
      await mkdirDurable(path.dirname(this.file));
      await this.checkDirectory();
      await writeFileDurable(this.file, raw, 0o600, () => { if (!stillCurrent() || byOperator && input.text !== sourceText) throw Error("Turn changed before rule publication; rule not saved"); }, syncDirStrict,
        () => { this.uncertain = true; });
      this.book = candidate; this.uncertain = false;
      return this.snapshot();
    });
    this.queue = next; return next;
  }
}
