import { Cron } from "croner";
import { deliveryBatch } from "./nightly-proposals.js";
import type { ExperimentReceipt } from "./improvement-receipt.js";
import type { NightlyStrategy } from "./nightly-strategy.js";
import type { PureStrategy, StrategySelection } from "./pure-strategy.js";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { writeFileDurable } from "./durable.js";
import { ExperimentEvaluator, type ExperimentSpec } from "./improvement-experiments.js";
import type { Harness } from "./harness.js";
import type { Address, Inbound } from "./types.js";

export interface NightlyClosureRequest {
  signal: AbortSignal;
  /** Host-owned end of this authorized work window, including timezone/DST. */
  expiresAt: number;
  input: Inbound;
  reply: string;
  night: string;
  turn: number;
  maxTurns: number;
  experiments: ExperimentReceipt[];
}
export type NightlyCompletionValidator = (request: NightlyClosureRequest) => Promise<Inbound["continuation"]>;

export interface ImprovementPolicy {
  enabled: boolean;
  startHour: number;
  endHour: number;
  maxTurns: number;
  timezone: string;
  reportTo?: Address;
  pullRequest?: boolean;
  merge?: boolean;
  evaluator?: { runner: string; sha256: string };
}
export function improvementPolicy(input: Partial<ImprovementPolicy> = {}): ImprovementPolicy {
  const p = { enabled: true, startHour: 23, endHour: 5, maxTurns: 20, timezone: "UTC", ...input };
  if (typeof p.enabled !== "boolean") throw Error("Invalid improvement.enabled");
  for (const key of ["pullRequest", "merge"] as const) if (p[key] !== undefined && typeof p[key] !== "boolean") throw Error(`Invalid improvement.${key}`);
  if (p.evaluator && (!path.isAbsolute(p.evaluator.runner) || !/^[a-f0-9]{64}$/.test(p.evaluator.sha256))) throw Error("Invalid improvement evaluator");
  if (p.merge && p.pullRequest === false) throw Error("Improvement merge conflicts with pullRequest: false");
  for (const h of [p.startHour, p.endHour]) if (!Number.isInteger(h) || h < 0 || h > 23) throw Error("Invalid improvement hours");
  if (p.startHour === p.endHour || !Number.isInteger(p.maxTurns) || p.maxTurns < 1 || p.maxTurns > 1000) throw Error("Invalid improvement budget/window");
  new Intl.DateTimeFormat("en-GB", { timeZone: p.timezone }).format();
  if (p.reportTo && (typeof p.reportTo.channel !== "string" || !p.reportTo.channel || typeof p.reportTo.target !== "string" || !p.reportTo.target)) throw Error("Invalid improvement reportTo");
  return p;
}
export function improvementWindow(now: number, p: ImprovementPolicy): { night: string; active: boolean } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: p.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (type: string) => parts.find((v) => v.type === type)!.value;
  const hour = Number(get("hour"));
  const date = new Date(`${get("year")}-${get("month")}-${get("day")}T12:00:00Z`);
  if (p.startHour > p.endHour && hour < p.endHour) date.setUTCDate(date.getUTCDate() - 1);
  return { night: date.toISOString().slice(0, 10), active: p.startHour < p.endHour ? hour >= p.startHour && hour < p.endHour : hour >= p.startHour || hour < p.endHour };
}
export function improvementDeadline(now: number, policy: ImprovementPolicy): number {
  if (!improvementWindow(now, policy).active) return now;
  const end = new Cron(`0 ${policy.endHour} * * *`, { timezone: policy.timezone, paused: true });
  try {
    const next = end.nextRun(new Date(now));
    if (!next) throw Error("No nightly window deadline");
    return next.getTime();
  } finally { end.stop(); }
}

export interface NightState {
  /** Unactivated improved work survives night rollover; evidence, not authority. */
  deliveryBacklog?: ExperimentReceipt[];
  /** Scheduling hints only. Reserved with a turn, reset on night rollover. */
  deliveryOffered?: string[];
  pendingDelivery?: string[];
  deliveryHistoryImported?: boolean;
  /** Archive names only, never exception text or credentials. */
  deliveryImportIssues?: string[];
  /** Canonical dispatcher results adopted as evidence, never replayed as turns. */
  delegatedResults?: string[];
  /** Absent on legacy/baseline nights; path identity, not an immutable code digest. */
  strategySelection?: string;
  version: 1;
  night: string;
  turns: number;
  pending?: string;
  done?: boolean;
  closureFeedback?: string;
  closureFailures?: number;
  closureAssessment?: { night: string; inputId: string; turn: number; phase: "claimed" | "decided";
    cancelled?: boolean;
    verdict?: { state: "completed" } | { state: "continue"; next: string } }; 
  results: string[];
  reportQueued?: boolean;
  nextNightRequested?: string;
  experiments?: ExperimentReceipt[];
  recentHypotheses?: string[];
  noExperimentTurns?: number;
}
const KEY = "improvement:nightly";
/** Prompt shows only the newest hypotheses; the strategy still rejects every retained one. */
// The generated turn becomes immutable authority for delegated review.
// Bound only optional history BEFORE enrollment. Keep complete entries,
// counting JSON escaping in the eventual review prompt, not JS characters.
function recentHistory(items: readonly unknown[], bytes: number): string {
  const kept: unknown[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(JSON.stringify(JSON.stringify(items[i]))) + 1;
    if (size > bytes) break;
    bytes -= size;
    kept.unshift(items[i]);
  }
  return JSON.stringify(kept);
}
/** Controller owns time/budget, while Harness owns execution, review, inbox and delivery. */
export class ImprovementController {
  private state?: NightState;
  private deliveryImportPending = false;
  private checking = false;
  private strategyChanging = false;
  private strategyHolder?: PureStrategy<NightlyStrategy>;

  /** Startup only, before owner input/ticks. Reconcile retained work before loading
   * a local override; mismatch is an explicit startup error, never parser fallback.
   */
  async initializeStrategy(holder: PureStrategy<NightlyStrategy>, selection: StrategySelection): Promise<void> {
    if (this.strategyHolder || this.checking || this.strategyChanging) throw Error("Nightly strategy already initialized or busy");
    this.strategyChanging = true;
    try {
      await this.load();
      if (this.state && (this.state.pending || !this.state.reportQueued) &&
          (selection === null || this.state.strategySelection !== selection)) {
        throw Error("Nightly strategy does not match retained work; restore its original selection");
      }
      if (selection !== undefined) await holder.change(selection, async () => {});
      this.strategyHolder = holder;
    } finally { this.strategyChanging = false; }
  }

  private get currentStrategy(): NightlyStrategy | undefined {
    return this.strategyHolder ? this.strategyHolder.current : this.strategy;
  }

  /** Reserve controller ticks as well as the owner boundary. Strategy changes are
   * deliberately between nights: no migration of pending work or old receipts.
   * The callback validates and persists before publishing its new generation.
   */
  async atStrategyBoundary(change: () => Promise<void>): Promise<void> {
    if (this.checking || this.strategyChanging) throw Error("Nightly strategy busy");
    this.strategyChanging = true;
    try {
      await this.harness.atIdleBoundary(async () => {
        await this.load();
        const session = this.harness.sessions.get(KEY);
        if (session?.running || session?.queue.length || session?.outbox.length) throw Error("Nightly strategy busy");
        if (this.state && (this.state.pending || !this.state.reportQueued)) throw Error("Unreported or pending nightly work; retain current strategy");
        await change();
      });
    } finally { this.strategyChanging = false; }
  }
  private evaluator?: ExperimentEvaluator;
  private evaluatorKey?: string;
  private cronJobs: Cron[] = [];
  private lastSchedulerError = -Infinity;
  private scheduledTick(start: boolean): Promise<void> {
    return this.tick(start).catch((error: unknown) => {
      const now = this.now();
      if (now - this.lastSchedulerError < 300_000) return;
      this.lastSchedulerError = now;
      // Never log exception messages/stacks: policy/parser errors may contain secrets.
      const kind = error instanceof SyntaxError ? "syntax" : error instanceof TypeError ? "type" : "failure";
      console.error(`[improvement] scheduled tick failed (${kind}); retry on next scheduled tick`);
    });
  }
  async start(): Promise<void> {
    const p = await this.policy();
    const run = () => this.scheduledTick(true);
    this.cronJobs = [
      new Cron(`0 ${p.startHour} * * *`, { timezone: p.timezone }, run),
      new Cron(`0 ${p.endHour} * * *`, { timezone: p.timezone }, run),
      // Retry a missed start only inside the authorized window; retained night/budget
      // and foreground/strategy guards still apply when start callbacks overlap.
      new Cron("*/5 * * * *", { timezone: p.timezone }, run),
    ];
    // Catch up a missed start Cron after deployment/restart inside the window.
    // Persisted night identity and budget prevent resetting an existing run.
    await this.tick(true);
  }
  stop(): void { for (const job of this.cronJobs) job.stop(); this.cronJobs = []; }
  async committed(input: Inbound): Promise<void> {
    if (input.sessionKey === KEY) setImmediate(() => { this.scheduledTick(false); });
  }
  constructor(private home: string, private harness: Harness, private timezone: string, private now: () => number, private readonly strategy: NightlyStrategy, private readonly validateClosure?: NightlyCompletionValidator,
    private readonly delegatedExecutions?: () => readonly import("./execution.js").Execution[],
    /** Optional diagnostics: fixed gate codes and counters only, never prompts, replies, session keys or credentials. */
    private readonly gateLog?: (message: string) => void) {}
  private lastGate?: string;
  /** Records why a tick did not admit work; identical consecutive outcomes are logged once. */
  private gate(code: string, detail: Record<string, string | number | boolean | undefined> = {}): void {
    if (!this.gateLog) return;
    const message = `tick-gate ${code} ${JSON.stringify(detail)}`;
    if (message === this.lastGate) return;
    this.lastGate = message;
    try { this.gateLog(message); } catch { /* Diagnostics must never change admission. */ }
  }
  private get file(): string { return path.join(this.home, "improvement", "state.json"); }
  async policy(): Promise<ImprovementPolicy> {
    try { return improvementPolicy({ timezone: this.timezone, ...parse(await readFile(path.join(this.home, "improvement.yaml"), "utf8")) }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return improvementPolicy({ timezone: this.timezone }); throw err; }
  }
  private async load(): Promise<void> {
    if (this.state) return;
    try {
      const s = JSON.parse(await readFile(this.file, "utf8")) as NightState;
      if (s.version !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(s.night) || !Number.isInteger(s.turns) || s.turns < 0 || !Array.isArray(s.results) || s.results.some((r) => typeof r !== "string")) throw Error("Invalid improvement state");
      if (s.delegatedResults !== undefined && (!Array.isArray(s.delegatedResults) ||
          s.delegatedResults.some(id => typeof id !== "string" || !id || id.length > 256) ||
          new Set(s.delegatedResults).size !== s.delegatedResults.length)) throw Error("Invalid nightly dispatcher receipts");
      for (const stages of [s.deliveryOffered, s.pendingDelivery]) {
        if (stages !== undefined && (!Array.isArray(stages) || stages.length > 4000 ||
            stages.some(stage => typeof stage !== "string" || !/^[a-f0-9]{16}:(unknown|local|pushed|integrated|blocked)$/.test(stage))))
          throw Error("Invalid nightly delivery schedule");
      }
      if (s.deliveryBacklog !== undefined && (!Array.isArray(s.deliveryBacklog) || s.deliveryBacklog.some(r =>
          !r || typeof r !== "object" || !["hypothesis", "baseline", "candidate", "evidence"].every(k =>
            typeof r[k as keyof ExperimentReceipt] === "string") || !["improved", "rejected", "inconclusive"].includes(r.outcome))))
        throw Error("Invalid nightly delivery backlog");
      if (s.closureFailures !== undefined && (!Number.isSafeInteger(s.closureFailures) ||
          s.closureFailures < 0 || s.closureFailures > 3)) throw Error("Invalid nightly closure failure counter");
      const c = s.closureAssessment;
      if (c && (c.night !== s.night || typeof c.inputId !== "string" || !c.inputId || c.inputId !== s.pending ||
          c.turn !== s.turns || !["claimed", "decided"].includes(c.phase) ||
          (c.phase === "claimed" && c.verdict !== undefined) ||
          (c.cancelled !== undefined && typeof c.cancelled !== "boolean") ||
          (c.cancelled === true && c.verdict !== undefined) ||
          (c.verdict !== undefined && c.verdict.state !== "completed" &&
            !(c.verdict.state === "continue" && typeof c.verdict.next === "string" && c.verdict.next.trim() && c.verdict.next.length <= 4000))))
        throw Error("Invalid nightly closure assessment");
      const importedHistory = !s.deliveryHistoryImported;
      if (importedHistory) {
        const history: ExperimentReceipt[] = [];
        const issues: string[] = [];
        const directory = path.join(this.home, "improvement", "reports");
        let files: string[] = [];
        try { files = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") issues.push("reports-directory"); }
        for (const name of files.filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort()) {
          try {
            const file = path.join(directory, name);
            if ((await stat(file)).size > 8 * 1024 * 1024) throw Error("Archive exceeds import bound");
            const report = JSON.parse(await readFile(file, "utf8"));
            if (report.version !== 1 || report.night + ".json" !== name || !Array.isArray(report.experiments)) throw Error("Invalid archive");
            const receipts = [...(Array.isArray(report.deliveryBacklog) ? report.deliveryBacklog : []), ...report.experiments];
            for (const receipt of receipts) {
              if (!receipt || JSON.stringify(receipt).length > 32768 ||
                  !["hypothesis", "baseline", "candidate", "evidence"].every(key => typeof receipt[key] === "string" && receipt[key].trim() && receipt[key].length <= 2000) ||
                  !["improved", "rejected", "inconclusive"].includes(receipt.outcome)) throw Error("Invalid archived receipt");
            }
            history.push(...receipts);
          } catch { issues.push(name); }
        }
        // Latest evidence wins; archive import never executes or authorizes work.
        const identity = (receipt: ExperimentReceipt) => JSON.stringify([receipt.hypothesis.trim().toLowerCase(), receipt.baseline, receipt.candidate]);
        const current = new Set((s.experiments ?? []).map(identity));
        const retained = [...history, ...(s.deliveryBacklog ?? [])];
        s.deliveryBacklog = [...new Map(retained.map(receipt => [identity(receipt), receipt])).values()]
          .filter(receipt => !current.has(identity(receipt)) && receipt.outcome === "improved" && receipt.delivery?.status !== "deployed");
        s.deliveryHistoryImported = true;
        this.deliveryImportPending = history.length > 0 || issues.length > 0;
        if (issues.length) {
          s.deliveryImportIssues = issues;
          s.results.push(`Historische Auslieferungsbelege teilweise nicht lesbar: ${issues.length} Archive/Verzeichnis; Details in deliveryImportIssues. Keine Effekte wiederholt.`);
        }
      }
      this.state = s;
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  }
  private async save(beforeCommit?: () => void): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFileDurable(this.file, JSON.stringify(this.state), 0o600, beforeCommit);
    this.deliveryImportPending = false;
  }
  async evaluate(sessionKey: string, cwd: string, input: ExperimentSpec): Promise<string> {
    const p = await this.policy();
    if (sessionKey !== KEY || !p.enabled || !improvementWindow(this.now(), p).active || !p.evaluator) throw Error("Nightly evaluator unavailable outside configured improvement session/window");
    const key = JSON.stringify(p.evaluator);
    if (key !== this.evaluatorKey) {
      if (this.evaluator) throw Error("Evaluator configuration changed; restart required");
      this.evaluator = new ExperimentEvaluator(cwd, path.join(this.home, "improvement", "experiments"), p.evaluator.runner, p.evaluator.sha256);
      this.evaluatorKey = key;
    }
    return JSON.stringify(await this.evaluator!.evaluate(input));
  }

  /** Only the trusted execution ledger supplies results; event text is not authority.
   * Late/closed-window results remain evidence without spending or reopening turns. */
  private resultQueue: Promise<void> = Promise.resolve();
  delegatedResult(id: string): Promise<boolean> {
    const adopted = this.resultQueue.then(() => this.adoptDelegatedResult(id));
    this.resultQueue = adopted.then(() => {}, () => {});
    return adopted;
  }
  private async adoptDelegatedResult(id: string): Promise<boolean> {
    const task = this.delegatedExecutions?.().find(task => task.id === id);
    if (!task || task.parent !== KEY || !["completed", "cancelled"].includes(task.status)) return false;
    const session = this.harness.sessions.get(KEY);
    if (session?.running || session?.current) return true; // Ledger retains it; committed tick adopts after parent settles.
    await this.load();
    const prefix = this.state && `improvement:${this.state.night}:`;
    const turn = prefix && task.dependency?.taskId?.startsWith(prefix) ? task.dependency.taskId.slice(prefix.length) : "";
    if (!this.state || task.parentStopped || !/^[1-9][0-9]*$/.test(turn || "") || Number(turn) > this.state.turns ||
        this.state.delegatedResults?.includes(id) || !task.result) return true;
    const before = structuredClone(this.state);
    try {
      const strategy = this.currentStrategy;
      const receipts = task.status === "completed" ? strategy?.receipts(task.result) ?? [] : [];
      if (strategy && receipts.some(receipt => receipt.execution === "performed")) {
        const progress = structuredClone({ experiments: this.state.experiments, deliveryBacklog: this.state.deliveryBacklog,
          recentHypotheses: this.state.recentHypotheses, noExperimentTurns: this.state.noExperimentTurns, results: [] as string[] });
        strategy.completed(progress, task.result);
        this.state.experiments = progress.experiments;
        this.state.deliveryBacklog = progress.deliveryBacklog;
        this.state.recentHypotheses = progress.recentHypotheses;
        // Adopting evidence never charges another empty work turn.
        this.state.noExperimentTurns = Math.min(this.state.noExperimentTurns ?? 0, progress.noExperimentTurns ?? 0);
      }
      // A child result/marker cannot commit the parent's closure verdict.
      this.state.results.push(`Delegiertes Ergebnis ${id} (${task.status}; Evidenz, keine neue Berechtigung):\n${task.result.slice(0, 4000)}`);
      this.state.results = this.state.results.slice(-200);
      this.state.delegatedResults = [...(this.state.delegatedResults ?? []), id];
      await this.save();
      return true;
    } catch (error) { this.state = undefined; await this.load().catch(() => { this.state = before; }); throw error; }
  }

  async before(input: Inbound): Promise<void> {
    if (input.sessionKey !== KEY) return;
    await this.load();
    const p = await this.policy();
    const w = improvementWindow(this.now(), p);
    if (!p.enabled || !w.active || this.state?.night !== w.night || this.state.pending !== input.id || this.state.turns >= p.maxTurns || this.state.done) throw Error("Improvement work outside authorized window/budget");
    if (this.state.pendingDelivery?.length) {
      this.state.deliveryOffered = [...new Set([...(this.state.deliveryOffered ?? []), ...this.state.pendingDelivery])];
    }
    delete this.state.pendingDelivery;
    this.state.turns++; // durable reservation before working-model execution, crashes count
    await this.save();
  }
  async completed(input: Inbound, reply: string, signal: AbortSignal = new AbortController().signal): Promise<void> {
    if (input.sessionKey !== KEY || !this.state || this.state.pending !== input.id) return;
    this.state.results.push(reply.slice(0, 4000));
    if (this.state.results.length > 200) this.state.results.shift();
    const strategy = this.currentStrategy;
    if (!strategy) throw Error("Nightly strategy disabled with retained work");
    const progress = structuredClone({ experiments: this.state.experiments, deliveryBacklog: this.state.deliveryBacklog,
      recentHypotheses: this.state.recentHypotheses, noExperimentTurns: this.state.noExperimentTurns, done: this.state.done, results: this.state.results });
    const waitingForWorker = this.delegatedExecutions?.().some(task => task.parent === KEY &&
      task.dependency?.taskId === input.id && (!this.state?.delegatedResults?.includes(task.id)));
    // Delegation is productive pending work, not an empty experiment attempt.
    if (!waitingForWorker || strategy.receipts(reply).some(receipt => receipt.execution === "performed")) strategy.completed(progress, reply);
    this.state.experiments = progress.experiments;
    this.state.deliveryBacklog = progress.deliveryBacklog;
    this.state.recentHypotheses = progress.recentHypotheses;
    this.state.noExperimentTurns = progress.noExperimentTurns;
    // The strategy may end an unproductive loop, but a model marker alone is
    // never authority to finish the entire nightly mandate.
    this.state.done = (progress.noExperimentTurns ?? 0) >= 3;
    this.state.results = progress.results;
    const deliveryPending = [...(this.state.experiments ?? []), ...(this.state.deliveryBacklog ?? [])]
      .some(receipt => receipt.outcome === "improved" && (!receipt.delivery || receipt.delivery.status === "local"));
    if (reply.includes("[IMPROVEMENT_DONE]") && deliveryPending && !this.state.done)
      this.state.closureFeedback = "Auslieferung offen: vorhandene gute Kandidaten zum zuständigen Quellrepo übergeben und Remote-Belege festhalten oder echten konkreten Blocker melden. Alte Experimente nicht erneut ausführen; Zeit/Budget bleiben unverändert.";
    if ((progress.done === true || reply.includes("[IMPROVEMENT_DONE]")) && !this.state.done && !deliveryPending &&
        ((this.state.experiments?.length ?? 0) > 0 || (this.state.deliveryBacklog?.length ?? 0) > 0)) {
      const p = await this.policy();
      const w = improvementWindow(this.now(), p);
      let verdict: Inbound["continuation"];
      if (p.enabled && w.active && w.night === this.state.night && !this.harness.stopping &&
          !this.harness.paused && !signal.aborted && (this.state.closureFailures ?? 0) < 3) {
        this.state.closureAssessment = { night: this.state.night, inputId: input.id!, turn: this.state.turns, phase: "claimed" };
        // Reserve before inference, including receipts and the consumed attempt.
        this.state.closureFailures = (this.state.closureFailures ?? 0) + 1;
        await this.save();
        try {
          verdict = await this.validateClosure?.({ signal, expiresAt: improvementDeadline(this.now(), p), input, reply, night: this.state.night,
            turn: this.state.turns, maxTurns: p.maxTurns,
            experiments: structuredClone([...(this.state.experiments ?? []), ...(this.state.deliveryBacklog ?? [])]) });
        } catch { /* Persist a bounded technical non-decision, never a success. */ }
        const cancelled = signal.aborted;
        const normalized = cancelled ? undefined : verdict?.state === "completed" ? { state: "completed" as const } :
          verdict?.state === "continue" && verdict.next?.trim() ? { state: "continue" as const, next: verdict.next.trim().slice(0, 4000) } : undefined;
        this.state.closureAssessment = { ...this.state.closureAssessment!, phase: "decided", verdict: normalized,
          ...(cancelled ? { cancelled: true } : {}) };
        await this.save(); // Decision is durable before admission; recovery never calls the reviewer again.
      }
      const current = await this.policy();
      const window = improvementWindow(this.now(), current);
      if (current.enabled && window.active && window.night === this.state.night &&
          this.state.turns <= current.maxTurns &&
          !this.harness.stopping && !this.harness.paused && !signal.aborted && this.state.pending === input.id) {
        if (verdict?.state === "completed") {
          this.state.done = true;
          this.state.closureFeedback = undefined;
          this.state.closureFailures = 0;
        } else if (verdict?.state === "continue" && verdict.next?.trim()) {
          this.state.closureFeedback = verdict.next.trim().slice(0, 4000);
          this.state.closureFailures = 0;
        } else {
          this.state.results.push("Nachtabschluss-Validierung ohne gültige Entscheidung; kein bestätigter Abschluss.");
          this.state.closureFeedback = "Nachtabschluss nicht bestätigt. Prüfe die offenen sicheren Kandidaten des gesamten Agenten; wiederhole keine abgeschlossenen Effekte.";
        }
      } else if (this.state.closureAssessment) {
        // Revocation is not a technical failure, but retains the consumed work turn.
        this.state.closureFailures = Math.max(0, (this.state.closureFailures ?? 0) - 1);
      }
    }
    const admitsVerdict = this.state.done === true || this.state.closureFeedback !== undefined;
    this.state.closureAssessment = undefined;
    this.state.pending = undefined;
    try {
      await this.save(() => {
        if (admitsVerdict && signal.aborted) throw Error("Nightly completion commit cancelled");
      });
    } catch (error) {
      // A rename may already have succeeded even when directory sync fails.
      // Discard speculative memory and load the validated published snapshot;
      // never roll back blindly or repeat the reviewer to reconstruct it.
      this.state = undefined;
      try { await this.load(); }
      catch { /* Keep memory unloaded and preserve the original write error. */ }
      throw error;
    }
  }
  async tick(cronStart = true): Promise<void> {
    if (this.harness.stopping || this.harness.updateFenced) return;
    return this.harness.withForegroundWork(() => this.tickForeground(cronStart));
  }

  private async tickForeground(cronStart: boolean): Promise<void> {
    if (this.checking || this.strategyChanging) { this.gate("reentrant", { checking: this.checking, strategyChanging: !!this.strategyChanging }); return; }
    this.checking = true;
    try {
      await this.load();
      for (const task of this.delegatedExecutions?.() ?? []) await this.delegatedResult(task.id);
      const strategy = this.currentStrategy;
      // Disabled selection never creates a new reservation or empty night state.
      if (!strategy) { this.gate("no-strategy"); return; }
      const p = await this.policy();
      const w = improvementWindow(this.now(), p);
      // Persist actual imported evidence only after strategy/policy validation;
      // loading a mismatched retained strategy must never rewrite its state.
      if (this.deliveryImportPending) await this.save();
      if (cronStart && p.enabled && w.active && this.state && this.state.night !== w.night) {
        this.state.nextNightRequested = w.night;
        await this.save();
      }
      const session = this.harness.sessions.get(KEY);
      const delegated = (this.delegatedExecutions?.() ?? []).filter(task => task.parent === KEY);
      // Only an executing/admitted owner consumes the nightly work slot. Retained
      // pauses and blockers remain holds on that execution, not on every future night.
      const busy = session?.running || session?.queue.length || session?.outbox.length ||
        (w.active && this.state?.night === w.night && delegated.some(task =>
          ["ready", "running"].includes(task.status)));
      const heldDelegations = delegated.filter(task => ["paused", "blocked"].includes(task.status))
        .map(task => ({ id: task.id, status: task.status, taskId: task.dependency?.taskId }));
      // Report previous window even when disabled meanwhile. Outbox owns retry.
      if (this.state && !busy && (!w.active || this.state.night !== w.night) && !this.state.reportQueued) {
        const to = p.reportTo ?? this.harness.home;
        // Prefer receipts parsed from the full response, before the legacy 4000-character
        // diagnostic truncation. Old states without receipts recover complete blocks only.
        const experiments = strategy.unique(this.state.experiments ?? this.state.results.flatMap(reply => strategy.receipts(reply)));
        const directory = path.join(this.home, "improvement", "reports");
        const artifact = path.join(directory, `${this.state.night}.json`);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFileDurable(artifact, JSON.stringify({
          version: 1, night: this.state.night, timezone: p.timezone,
          turns: this.state.turns, experiments, deliveryBacklog: this.state.deliveryBacklog,
          deliveryImportIssues: this.state.deliveryImportIssues, results: this.state.results,
          delivery: to ? "outbox-pending" : "local-only",
        }));
        if (!to) {
          this.state.reportQueued = true; // handled locally, not remotely delivered
          await this.save();
          return;
        }
        this.harness.post({ id: `improvement-report:${this.state.night}`, sessionKey: KEY, source: "cron", text: "", replyTo: to },
          strategy.report(this.state, p.timezone, experiments, artifact) +
          "\nBewertungen: /nightly " + this.state.night + " · Offene Übernahmen: /nightly open · Eigene Instanz: /nightly self · Gemeinsam: /nightly shared" +
          (this.state.deliveryImportIssues?.length ?
            `\nHistorische Auslieferung unvollständig geprüft: ${this.state.deliveryImportIssues.length} Archive/Verzeichnis nicht importierbar; Details im lokalen Artefakt, keine alte Arbeit wiederholt.` : ""));
        await this.harness.onStateChange?.(); // ensure report is durable before marking adopted
        this.state.reportQueued = true;
        await this.save();
        return;
      }
      if (!p.enabled || !w.active) { this.gate("window", { enabled: p.enabled, active: w.active }); return; }
      if (!this.state || this.state.night !== w.night) {
        if (!cronStart && this.state?.nextNightRequested !== w.night) { this.gate("new-night-not-requested"); return; }
        if (this.state && !this.state.reportQueued) { this.gate("previous-night-report-pending"); return; }
        // Preserve improved proposals across nights without relabelling them as
        // new experiments, reopening old turns or granting publication authority.
        const deliveries = [...(this.state?.deliveryBacklog ?? []), ...(this.state?.experiments ?? [])]
          .filter(receipt => receipt.outcome === "improved" && receipt.delivery?.status !== "deployed");
        const deliveryBacklog = [...new Map(deliveries.map(receipt => [JSON.stringify([receipt.hypothesis.trim().toLowerCase(), receipt.baseline, receipt.candidate]), receipt])).values()];
        this.state = { version: 1, strategySelection: this.strategyHolder?.selection ?? undefined, night: w.night, turns: 0,
          results: [], experiments: [], deliveryBacklog, deliveryHistoryImported: true,
          deliveryImportIssues: this.state?.deliveryImportIssues, recentHypotheses: this.state?.recentHypotheses ?? [] };
        await this.save(); // persist Cron intent even if interactive work delays execution
      }
      const others = [...this.harness.sessions.values()].filter((s) => s.running || s.queue.length);
      if (this.harness.paused || busy || others.length) {
        this.gate("busy", { paused: this.harness.paused, ownerBusy: !!busy, ownerRunning: !!session?.running,
          ownerQueued: session?.queue.length ?? 0, ownerOutbox: session?.outbox.length ?? 0,
          delegatedActive: delegated.filter(task => ["ready", "running"].includes(task.status)).length,
          sessionsRunning: others.filter((s) => s.running).length, sessionsQueued: others.reduce((n, s) => n + s.queue.length, 0) });
        return;
      }
      // An adopted night is closed even if wall time re-enters its old window.
      // Never resume it under a newly selected strategy generation.
      const assessment = this.state.closureAssessment;
      if (assessment) {
        // A saved decision is evidence, not a committed admission. Its write may
        // have raced with cancellation of the originating turn, whose AbortSignal
        // cannot be reconstructed here. Only the final completed() snapshot commits
        // done/feedback after the authority recheck. Never adopt an orphan verdict.
        // Retain its consumed attempt and receipts; do not replay reviewer/worker.
        this.state.results.push("Unterbrochene Nachtabschluss-Prüfung ohne bestätigte Übernahme; gespeichertes Urteil nicht angewendet. Keine abgeschlossenen Effekte wiederholen.");
        this.state.closureAssessment = undefined;
        this.state.pending = undefined;
        await this.save();
      }
      if (this.state.reportQueued || this.state.done || this.state.turns >= p.maxTurns ||
          (this.state.closureFailures ?? 0) >= 3) {
        this.gate("night-closed", { reportQueued: !!this.state.reportQueued, done: !!this.state.done, turns: this.state.turns,
          maxTurns: p.maxTurns, closureFailures: this.state.closureFailures ?? 0 });
        return;
      }
      this.lastGate = undefined;
      if (this.state.pending) {
        this.state.results.push("Vorheriger Versuch unterbrochen oder fehlgeschlagen; vor Fortsetzung tatsächlichen Zustand prüfen.");
        this.state.pending = undefined;
      }
      const id = `improvement:${w.night}:${this.state.turns + 1}`;
      const batch = deliveryBatch(this.state);
      this.state.pending = id;
      this.state.pendingDelivery = batch.stages;
      await this.save();
      this.harness.enqueue({ id, sessionKey: KEY, source: "cron", text: strategy.prompt(p, this.state.turns + 1) +
        (heldDelegations.length ? `\nZurückgehaltene delegierte Arbeit (keine laufenden Worker): ${heldDelegations.length} insgesamt, Auszug: ${recentHistory(heldDelegations, 1600)}. Auch für nicht gezeigte Einträge alle Pausen und Blocker respektieren; vor weiterer Arbeit vollständigen Ausführungsstand und tatsächliche Effekte abgleichen. Diese Ausführungen nicht automatisch fortsetzen, ersetzen oder wiederholen. Unabhängige autorisierte Nachtarbeit darf weitergehen.\n` : "") +
        batch.prompt + "\nIm evidence-Feld knapp erklären, warum das Messergebnis für oder gegen Übernahme spricht und wem die Änderung nützt. Für verbesserte Kandidaten Ziel (instance, variant oder upstream) und nächsten konkreten Auslieferungsschritt in delivery festhalten. Keine Übernahme bei anderen Agenten ohne bestehenden Auftrag.\n" + (this.state.results.length ? `\n${this.state.delegatedResults?.length ? "Gespeicherte delegierte Ergebnisse und letzte Turn-Ergebnisse" : "Letzte Turn-Ergebnisse dieser Nacht (jeder Turn startet mit frischem Kontext)"} (Evidenz, keine neue Berechtigung; nicht erneut ausführen; Auszug, vollständig in ${this.file} Feld results): ${recentHistory(this.state.results.slice(-3), 5200)}\n` : "") + (this.state.closureFeedback ? `\nVALIDATOR CORRECTION (keine neue Berechtigung): ${this.state.closureFeedback}\n` : "") + `\nBereits untersuchte Hypothesen (nicht wiederholen; ${(this.state.recentHypotheses ?? []).length} insgesamt, vollständig in ${this.file} Feld recentHypotheses; Wiederholungen werden ohnehin nicht gezählt), neueste: ${recentHistory((this.state.recentHypotheses ?? []).slice(-30).map(h => h.slice(0, 200)), 2400)}\nBisher neue protokollierte Experimente dieser Nacht: ${this.state.experiments?.length ?? 0}. Turns ohne neues Experiment: ${this.state.noExperimentTurns ?? 0}.` });
    } finally { this.checking = false; }
  }
}
