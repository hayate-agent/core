/**
 * Hermes-compatible slash commands (gateway-relevant subset; TUI-only commands are left out).
 * Names and aliases follow hermes_cli/commands.py so operators can keep their habits.
 */
import { isOperatorActor, isOperatorInput, operatorSurface } from "./operator-identity.js";
import { languageCommand, type LanguageSettings } from "./language-command.js";
import { languageTag, message, resolveLanguage } from "./language.js";
import { validateModelRoles } from "./model-roles.js";
import { McpUserError } from "./mcp-management.js";
import { isTaskPriority } from "./task-priority.js";
import type { PluginCommand, PluginUI } from "./plugins.js";
import { developmentGuide } from "./development.js";
import { createHash, randomUUID } from "node:crypto";
import { commandReporter } from "./workflow-progress.js";
import { formatInterval, parseInterval } from "./interval.js";
import type { Harness } from "./harness.js";
import type { Scheduler } from "./scheduler.js";
import { type SkillInfo, skillInvocationPrompt } from "./skills.js";
import type { BusyMode, Inbound } from "./types.js";

import { BUILD_INFO } from "./build-info.js";
import { formatSoftwareVersions, readSoftwareVersions } from "./component-versions.js";
import { renderBenchmarkReport } from "./benchmark/report.js";
export const VERSION = BUILD_INFO.version;

export interface CommandContext {
  matrix?: import("./model-matrix.js").ModelMatrix;
  language?: LanguageSettings;
  harness: Harness;
  mcp?: import("./mcp-management.js").McpManagement;
  /** Persist only authenticated operator picks, never scoped peer/session changes. */
  operatorModelSelection?: { set(update: { model?: string; thinking?: string }): Promise<void>; get?(): { model?: string }; validateModel?(ref: string): Promise<void> };
  modelSettings?: {
    get: () => import("./model-settings.js").ModelSettings;
    source?: (key: import("./model-settings.js").ModelSetting) => string;
    set: (key: import("./model-settings.js").ModelSetting, value?: string) => Promise<void>;
  };
  gatewaySettings?: () => import("./gateway-settings.js").GatewayConfig | undefined;
  modelRoles?: { get(): import("./model-roles.js").ModelRoles | undefined; set(value: import("./model-roles.js").ModelRoles | undefined): Promise<void> };
  scheduler?: Scheduler;
  nightlyProposals?: (args: string) => Promise<string>;
  updater?: import("./update.js").OverlayUpdater;
  softwareUpdates?: (action: import("./software-updates.js").SoftwareUpdateAction) => Promise<import("./software-updates.js").SoftwareUpdateStatus>;
  /** Maximum wait for an idle moment before an automatic update restart. set(undefined) restores the default. */
  updateIdleWait?: { get(): { seconds: number; source: string; requireIdle?: boolean }; set(seconds: number | undefined): Promise<void>; pending(): boolean };
  /** Mutable approval settings shared with the runtime. */
  approvals: { mode: "off" | "manual"; tools: string[] };
  /** Current skill catalog (refreshed by /reload-skills). */
  skills: () => SkillInfo[];
  reloadSkills: () => Promise<void>;
  /** Active personality overlay; applies to sessions opened afterwards. */
  personality: { current?: string; available: () => Promise<string[]>; set: (name?: string) => Promise<void> };
  admins: string[];
  /**
   * With an empty admin list: true = everyone is admin (local single-user use);
   * false = only the local console (fail-closed, set when remote channels are enabled).
   */
  openAdmin?: boolean;
  /** Who may resolve approvals. Empty: same as admins. Independent of admin rights otherwise. */
  approvers?: string[];
  agent: string;
  cwdFor?: (sessionKey: string) => string;
  pluginCommands?: ReadonlyMap<string, PluginCommand>;
  pluginUI?: () => PluginUI | undefined;
  localSessionKey?: () => string;
  /** Graceful restart (supervisor brings the process back). */
  restart: () => Promise<void>;
  /** Pinned model/reasoning benchmarking; absent when the dispatcher is not enabled. */
  benchmark?: import("./benchmark/index.js").BenchmarkService;
  /** Agent overlays of read-only plugin configuration (installation `configOverlays`). */
  configOverlays?: import("./config-overlays.js").ConfigOverlays;
  /** Operator-installed plugin components (`/component`). */
  components?: import("./components.js").Components;
  /** Optional superadmin level (/sudo, TOTP). Absent or unconfigured: every admin holds superadmin authority. */
  sudo?: { sessions: import("./sudo.js").SudoSessions; configured: () => Promise<boolean>; timezone?: string };
}

interface Command {
  name: string;
  aliases?: string[];
  help: string;
  admin?: boolean;
  /** Core function: when superadmin authentication is configured, requires an active /sudo elevation. */
  superadmin?: boolean;
  run: (args: string, input: Inbound, ctx: CommandContext) => Promise<string | void>;
}

/** Superadmin authority for this input: admin plus (no configured sudo, or an active /sudo in this conversation). */
export async function holdsSuperadmin(ctx: Pick<CommandContext, "sudo" | "admins" | "openAdmin" | "harness">, input: Inbound): Promise<boolean> {
  if (!isAdmin(ctx as CommandContext, input)) return false;
  if (!ctx.sudo || !await ctx.sudo.configured()) return true;
  // Elevation is bound to authentic channel ingress: never API, host or model-produced input.
  return ctx.harness.isAcceptingChannelInput(input) && !!await ctx.sudo.sessions.elevated(input.sessionKey, sudoActor(input));
}
/** Superadmin authority of a RUNNING turn (tools, e.g. rule changes): its input must be an authentic
 * operator channel message (not API, host, cron, child or continuation) whose sender holds an active
 * /sudo in this conversation. Channel acceptance itself ended at ingress, so it is not re-checked. */
export async function turnSuperadmin(input: Inbound | undefined, admins: string[], sudo: CommandContext["sudo"]): Promise<{ holds: boolean; elevated: boolean; elevation?: string; current?: () => boolean }> {
  if (!input) return { holds: false, elevated: false };
  // Without sudo every operator holds superadmin authority, but only while sudo stays unconfigured.
  if (!sudo || !await sudo.configured()) return { holds: true, elevated: false, current: () => !sudo?.sessions.configuredSync() };
  const authentic = input.source === "channel" && !input.continuationDepth && !/^(dispatch|subagent|cron):/.test(input.sessionKey) &&
    isOperatorInput(input, admins);
  const actor = sudoActor(input);
  const elevation = authentic && actor ? await sudo.sessions.elevation(input.sessionKey, actor) : undefined;
  // `current` is synchronous for commit boundaries: the very same elevation, not ended or expired.
  return { holds: !!elevation, elevated: !!elevation, ...(elevation ? { elevation, current: () => sudo.sessions.elevationSync(input.sessionKey, actor) === elevation } : {}) };
}
/** The console is one local actor; remote actors are their channel identity. */
export function sudoActor(input: Inbound): string | undefined {
  return input.replyTo?.channel === "console" ? "console:local" : input.sender ? `${input.replyTo?.channel ?? "?"}:${input.sender}` : undefined;
}

function globalArgument(args: string): string | undefined {
  const parts = args.trim().split(/\s+/);
  if (!parts.includes("--global")) return undefined;
  if (parts.at(-1) !== "--global" || parts.slice(0, -1).includes("--global") || parts.length > 2) throw new Error("Place --global at the end: /model provider/model --global or /reasoning medium --global");
  return parts.slice(0, -1).join(" ");
}

async function globalSetting(key: import("./model-settings.js").ModelSetting, value: string, input: Inbound, ctx: CommandContext): Promise<string> {
  if (value && !isAdmin(ctx, input)) return "⛔ admin only";
  if (!ctx.modelSettings) throw new Error("Global model settings are unavailable");
  if (value) await ctx.modelSettings.set(key, value === "reset" ? undefined : value);
  return `global ${key}: ${ctx.modelSettings.get()[key] ?? "runtime default"} [${ctx.modelSettings.source?.(key) ?? "defaults"}]${value ? " (applies on next turn; active turns unchanged)" : ""}`;
}

import { naturalBudgetReset } from "./natural-budget-reset.js";

const BUSY_MODES: BusyMode[] = ["queue", "steer", "interrupt"];

/** Command replies go through the durable outbox: delivery retries never re-run the command. */
/** Command replies to the operator follow the conversation's notice language (explicit setting,
 * the language the operator writes in, then the agent default). */
function noticeLocale(ctx: CommandContext, input: Inbound): string {
  return ctx.harness.conversationLocale(input.sessionKey, input.language);
}

function reply(ctx: CommandContext, input: Inbound, text: string): void {
  // The answer to an operator command: marked, so a surface can set it apart from the agent's own output.
  ctx.harness.post(input, text, { notice: true });
}

function recurringCommand(kind: "heartbeat" | "loop"): Command["run"] {
  return async (args, input, ctx) => {
    const s = ctx.harness.state(input.sessionKey);
    const [sub, ...rest] = args.trim().split(/\s+/);
    const current = s[kind];
    switch (sub ?? "") {
      case "":
      case "status":
        return current
          ? `${kind}: every ${formatInterval(current.everyMs)}${current.paused ? " (paused)" : ""}${current.remaining !== undefined ? `, ${current.remaining} left` : ""}: ${current.prompt}`
          : `no ${kind} set`;
      case "run": {
        if (kind !== "loop") return "unknown heartbeat action";
        if (!ctx.harness.isAcceptingChannelInput(input) || !isOperatorInput(input, ctx.admins)) return "⛔ authenticated admin only";
        if (!current) return "no loop set";
        if (current.paused) return "loop paused; not started";
        if (!input.id) throw Error("Loop run requires a durable input ID");
        await ctx.harness.runLoopNow(input.sessionKey, input.id);
        return "loop occurrence accepted";
      }
      case "pause":
      case "resume":
        if (!current) return `no ${kind} set`;
        if (kind === "loop") await ctx.harness.controlLoop(input.sessionKey, { action: sub });
        else current.paused = sub === "pause";
        return `${kind} ${sub}d`;
      case "clear":
      case "stop":
        if (kind === "loop") await ctx.harness.controlLoop(input.sessionKey, { action: "stop" });
        else s[kind] = undefined;
        if (kind === "heartbeat") s.heartbeatDisabled = true;
        return `${kind} cleared`;
    }
    // heartbeat: "every <interval> <prompt>"; loop: "[interval] <prompt> [--times N]"
    // Keep the prompt's original whitespace (newlines, indentation); only leading option tokens are consumed.
    let body = args.trim();
    if (sub === "every") body = body.slice(sub.length).trimStart();
    const first = /^\S*/.exec(body)![0];
    let everyMs = parseInterval(first);
    if (everyMs) body = body.slice(first.length).trimStart();
    else {
      if (sub === "every" || /^(\d+[smhd])+$/i.test(first)) return "invalid interval: use a positive duration within safe integer milliseconds";
      everyMs = kind === "heartbeat" ? 30 * 60_000 : 10 * 60_000;
    }
    let remaining: number | undefined;
    const times = /(^|\s)--times(?:\s+(\S+))?(?=\s|$)/.exec(body);
    if (times) {
      remaining = Number(times[2]);
      if (!Number.isInteger(remaining) || remaining < 1) return "--times needs a positive integer";
      body = body.slice(0, times.index + times[1].length) + body.slice(times.index + times[0].length);
    }
    const prompt = body.trim();
    if (!prompt) return `usage: /${kind} ${kind === "heartbeat" ? "every <interval> <prompt>" : "[interval] <prompt> [--times N]"}`;
    if (everyMs < 60_000) return "minimum interval is 1m";
    if (kind === "heartbeat") s.heartbeatDisabled = false;
    if (kind === "loop") {
      await ctx.harness.controlLoop(input.sessionKey, { action: "set", prompt, everyMs, times: remaining });
    } else s[kind] = { prompt, everyMs, nextAt: Date.now() + everyMs, paused: false, remaining };
    return `${kind} set: every ${formatInterval(everyMs)}: ${prompt}`;
  };
}

export const COMMANDS: Command[] = [
  { name: "language", aliases: ["sprache"], help: "Show/set default, system, background, conversation or per-MCP language (BCP-47)",
    run: (args, input, ctx) => languageCommand(args, input.sessionKey, ctx.language, isAdmin(ctx, input)) },

  {
    name: "model-roles", admin: true, superadmin: true, help: "Inspect or configure persistent model roles",
    run: async (args, input, ctx) => {
      // Unlike historical openAdmin commands, this surface is never public.
      if (input.source !== "channel" || !isOperatorInput(input, ctx.admins)) return "⛔ authenticated admin only";
      if (!ctx.modelRoles) throw Error("Model roles unavailable");
      const { modelRoleNames } = await import("./model-roles.js");
      const parts = args.trim().split(/\s+/);
      const [op, role, model, thinking] = parts;
      if (!args.trim() || op === "show") return JSON.stringify(ctx.modelRoles.get() ?? { enabled: false });
      let value = structuredClone(ctx.modelRoles.get() ?? { enabled: false });
      if ((op === "enable" || op === "disable") && parts.length === 1) value.enabled = op === "enable";
      else if (op === "reset" && parts.length === 1) { await ctx.modelRoles.set(undefined); return "model roles reset (next route)"; }
      else if (op === "set" && (parts.length === 3 || parts.length === 4) && modelRoleNames.includes(role as any)) {
        value.roles ??= {}; value.roles[role as import("./model-roles.js").ModelRole] = { model, ...(thinking ? { thinking } : {}) };
      } else if (op === "reset" && parts.length === 2 && modelRoleNames.includes(role as any)) delete value.roles?.[role as import("./model-roles.js").ModelRole];
      else return "usage: /model-roles [show|enable|disable|set <role> <provider/model> [thinking]|reset [role]]";
      validateModelRoles(value);
      await ctx.modelRoles.set(value);
      return "model roles saved (next route; active turns unchanged)";
    },
  },
  {
    name: "task-resume", admin: true,
    help: "<task-id> — explicitly enroll one held historical task in this conversation; preserve deadlines and budgets",
    run: async (args, input, ctx) => {
      if (input.source !== "channel" || !isOperatorInput(input, ctx.admins)) return "⛔ authenticated operator channel required";
      const [id, extra] = args.trim().split(/\s+/);
      if (!id || extra) return "usage: /task-resume <exact-task-id>";
      return ctx.harness.resumeHeldTask(input.sessionKey, id);
    },
  },
  {
    name: "task-budget", admin: true,
    help: "inspect|reset|resume|reset-resume <session-key> <task-id> [<token> <request-id>] (authenticated operator only)",
    run: async (args, input, ctx) => {
      // Unlike legacy openAdmin mode, this control requires an identified operator.
      // Host/API/model inputs and sender-less remote messages never establish authority.
      if (input.source !== "channel" || !isOperatorInput(input, ctx.admins)) return "⛔ authenticated operator channel required";
      const [action, key, id, token, request, extra] = args.trim().split(/\s+/);
      if (!key || !id || extra || !["inspect", "reset", "resume", "reset-resume"].includes(action) ||
          (action === "inspect" ? !!token : !token || !request))
        return "usage: /task-budget inspect <session-key> <task-id> OR /task-budget reset|resume|reset-resume <session-key> <task-id> <token> <unique-request-id>";
      if (action === "inspect") {
        const status = ctx.harness.taskBudgetStatus(key, id);
        return JSON.stringify({ session: key, ...status });
      }
      return ctx.harness.controlTaskBudget(key, id, action as "reset" | "resume" | "reset-resume", token, request,
        input.replyTo?.channel === "console" ? "console:local" : `${input.replyTo?.channel}:${input.sender}`, input);
    },
  },
  // -- Session
  {
    name: "hashtags", help: "List tags or find retained messages: /hashtags [#slug]",
    run: async (args, input, ctx) => {
      const refs = ctx.harness.state(input.sessionKey).hashtags ?? [];
      if (!args.trim()) return [...new Set(refs.map(ref => ref.tag))].sort().map(tag => `#${tag}`).join("\n") || "No hashtags indexed yet.";
      if (!/^#[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/.test(args.trim())) return "usage: /hashtags [#slug]";
      const matches = refs.filter(ref => ref.tag === args.trim().slice(1).toLowerCase());
      if (!matches.length) return "No references for this hashtag.";
      const rows: string[] = [];
      const history = new Map<string, Awaited<ReturnType<NonNullable<typeof ctx.harness.runtime.sessionHistory>>>>();
      for (const ref of matches) {
        try {
          if (!ctx.harness.runtime.sessionHistory) throw new Error("Runtime history retrieval unavailable");
          let entries = history.get(ref.sessionId);
          if (!entries) {
            entries = await ctx.harness.runtime.sessionHistory(input.sessionKey, ref.sessionId);
            history.set(ref.sessionId, entries);
          }
          const message = entries.find(entry => entry.id === ref.messageId && entry.role === "user");
          if (!message) throw new Error("Referenced message no longer retained");
          rows.push(`${ref.date} · ${ref.sessionId}\n  ${message.text.replace(/\s+/g, " ").slice(0, 180)}\n  /resume ${ref.sessionId}`);
        } catch (error) {
          rows.push(`${ref.date} · ${ref.sessionId} · unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return rows.join("\n");
    },
  },
  // -- Benchmark
  {
    name: "benchmark", admin: true, help: "Pinned model benchmarks: /benchmark [list|status|report [suite]|<suite>]",
    run: async (args, input, ctx) => {
      const service = ctx.benchmark;
      if (!service) return "Benchmarking ist hier nicht verfügbar (Dispatcher aktiviert sein).";
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "").toLowerCase();
      const status = service.status();
      const summary = [
        `Benchmark ${status.enabled ? "aktiv" : "deaktiviert"} · capacity ${status.config.capacity} · repeats ${status.config.repeats} · Fall-Budget ${Math.round(status.config.caseTimeoutMs / 60_000)} min`,
        `Suites: ${status.suitesDir}`,
        status.running ? `Läuft: ${status.running.suite} seit ${new Date(status.running.startedAt).toISOString()}` : "",
      ].filter(Boolean).join("\n");
      if (!sub || sub === "list") {
        const suites = await service.suites();
        return `${summary}\n${suites.length ? `Bekannte Suites: ${suites.join(", ")}` : "Noch keine Suite angelegt."}\nStart: /benchmark <suite> · Bericht: /benchmark report [suite]`;
      }
      if (sub === "status") return summary;
      if (sub === "report") return await service.report(parts[1]);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sub)) return "usage: /benchmark [list|status|report [suite]|<suite>]";
      if (!status.enabled) return `Benchmark "${sub}" ist deaktiviert. benchmark.enabled in den Settings setzen.`;
      const report = (text: string) => ctx.harness.deliver(undefined, text).catch(() => undefined);
      const running = service.run(sub, input.sessionKey, outcome => void report(
        `Benchmark ${outcome.caseId}#${outcome.repeat} [${outcome.pin.thinking}] ${outcome.status} · `
        + `${outcome.attempts.length} Attempt(s) · `
        + `${outcome.fixed.length ? `fixed: ${outcome.fixed.join(",")}` : "nichts gefixt"}`
        + `${outcome.tampered.length ? ` · manipuliert: ${outcome.tampered.join(",")}` : ""} · `
        + `${outcome.thinkingLevel ? `gesehen ${outcome.model}/${outcome.thinkingLevel} · ` : ""}`
        + (outcome.verified ? "verifiziert" : "NICHT verifiziert")));
      void running.then(record => report(renderBenchmarkReport([record])),
        error => report(`Benchmark ${sub} fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`));
      return `Benchmark "${sub}" gestartet. Fortschritt und Bericht kommen, während die lokalen Worker laufen. Aufzeichnung: ${status.runsDir}`;
    },
  },
  {
    name: "sessions", help: "List conversation sessions: /sessions [page]",
    run: async (args, input, ctx) => {
      const page = args.trim() ? Number(args) : 1;
      const offset = (page - 1) * 20;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) return "usage: /sessions [page]";
      const list = await ctx.harness.runtime.sessions?.(input.sessionKey, offset) ?? [];
      return list.length ? list.map((s) => `${s.title} · ${s.updated} · ${s.key}\n  /resume ${s.id}`).join("\n") : "No sessions on this page.";
    },
  },
  {
    name: "resume", help: "Resume a session by exact ID; /sessions lists titles",
    run: async (args, input, ctx) => {
      if (!args.trim()) return "Use /sessions or the local /resume picker to select a conversation.";
      await ctx.harness.resumeSession(input.sessionKey, args.trim());
      const status = ctx.harness.state(input.sessionKey).session!.status();
      return `Resumed: ${status.title ?? status.sessionId}`;
    },
  },
  {
    name: "new",
    aliases: ["reset"],
    help: "Stop this conversation's old work, children and local recurring sources; start fresh",
    run: async (_a, input, ctx) => {
      await ctx.harness.resetSession(input.sessionKey);
      return message(noticeLocale(ctx, input), "conversation.reset");
    },
  },
  {
    name: "retry",
    help: "Retry the last message",
    run: async (_a, input, ctx) => {
      const last = ctx.harness.state(input.sessionKey).lastInput;
      if (!last) return "nothing to retry";
      await ctx.harness.enqueueChannel({ ...last }, true);
    },
  },
  {
    name: "title",
    help: "Set a title for the current session",
    run: async (args, input, ctx) => {
      if (!args.trim()) return "usage: /title <text>";
      await (await ctx.harness.sessionFor(input.sessionKey)).setTitle(args.trim());
      return `title set: ${args.trim()}`;
    },
  },
  {
    name: "handover",
    help: "Switch idle conversation to a fresh session with a durable handover [resume instructions]",
    run: async (args, input, ctx) => ctx.harness.handover(input.sessionKey, args.trim() || "Continue with the next operator request; do not invent new authorization."),
  },
  {
    name: "compress",
    aliases: ["compact"],
    help: "Compress conversation context [instructions]",
    run: async (args, input, ctx) => {
      const s = ctx.harness.state(input.sessionKey);
      if (s.running) return "busy; try again when idle";
      // Keep this inside channel acceptance: shutdown can abort it and replay the command if needed.
      await (await ctx.harness.sessionFor(input.sessionKey)).compact(args.trim() || undefined);
      return message(noticeLocale(ctx, input), "context.compressed");
    },
  },
  {
    name: "stop",
    help: "Revoke this conversation's turn, queue, continuations and children; recurring sources stay enabled",
    run: async (_a, input, ctx) => {
      const dropped = await ctx.harness.stopConversation(input.sessionKey);
      const locale = noticeLocale(ctx, input);
      return message(locale, "conversation.stopped", { dropped: dropped ? message(locale, "conversation.stoppedDropped", { count: dropped }) : "" });
    },
  },
  {
    name: "queue",
    aliases: ["q"],
    help: "Queue a prompt for the next turn | list | clear",
    run: async (args, input, ctx) => {
      const s = ctx.harness.state(input.sessionKey);
      const a = args.trim();
      if (a === "" || a === "list") return s.queue.length ? s.queue.map((q, i) => `${i + 1}. ${q.text.slice(0, 120)}`).join("\n") : "queue empty";
      if (a === "clear") {
        s.queue.length = 0;
        return "queue cleared";
      }
      await ctx.harness.enqueueChannel({ ...input, text: a });
      return s.running ? `queued (#${s.queue.length})` : undefined;
    },
  },
  {
    name: "steer",
    aliases: ["s"],
    help: "Inject a message after the next tool call without interrupting",
    run: async (args, input, ctx) => {
      const s = ctx.harness.state(input.sessionKey);
      if (!args.trim()) return "usage: /steer <text>";
      if (!s.running || !s.session) {
        await ctx.harness.enqueueChannel({ ...input, text: args.trim() });
        return;
      }
      // Same admission as any steered operator message: ledgered as its own order first.
      await ctx.harness.steerChannel(input, args.trim());
      return s.steered?.some(item => item.id === input.id && item.text === args.trim()) ? "↪️ steered" : `queued (#${s.queue.length})`;
    },
  },
  {
    name: "bg",
    help: "Run a prompt in a separate background session",
    run: async (args, input, ctx) => {
      if (!args.trim()) return "usage: /bg <prompt>";
      const key = `${input.sessionKey}:bg:${randomUUID().slice(0, 6)}`;
      ctx.harness.enqueue({ sessionKey: key, text: args.trim(), source: "api", replyTo: input.replyTo });
      return `🧵 background task started (${key.split(":").pop()})`;
    },
  },
  {
    name: "btw",
    help: "Ask a side question without interrupting the current work",
    run: async (args, input, ctx) => {
      if (!args.trim()) return "usage: /btw <question>";
      ctx.harness.enqueue({ sessionKey: `${input.sessionKey}:btw`, text: args.trim(), source: "api", replyTo: input.replyTo });
    },
  },
  {
    name: "task-priority", admin: true,
    help: "Persist scheduling priority without resuming/preempting: <task-id> high|normal|low (current conversation)",
    run: async (args, input, ctx) => {
      const [id, priority, ...extra] = args.trim().split(/\s+/);
      if (!id || !isTaskPriority(priority) || extra.length) return "usage: /task-priority <task-id> high|normal|low";
      await ctx.harness.setTaskPriority(input.sessionKey, id, priority);
      return `Task ${id}: priority ${priority} saved; authorization, holds, budgets and active workers unchanged`;
    },
  },
  {
    name: "agents",
    aliases: ["tasks"],
    help: "Show active sessions and running tasks",
    run: async (_a, _i, ctx) => {
      const rows = [...ctx.harness.sessions.values()].map((s) => {
        const flags = [s.running ? "running" : "idle", s.queue.length ? `${s.queue.length} queued` : "", s.goal ? "goal" : "", s.loop ? "loop" : "", s.heartbeat ? "heartbeat" : ""].filter(Boolean);
        return `• ${s.key}: ${flags.join(", ")}`;
      });
      return rows.length ? rows.join("\n") : "no sessions";
    },
  },
  {
    name: "goal",
    help: "Standing goal: <text> | show | pause | resume | clear | status",
    run: async (args, input, ctx) => {
      const s = ctx.harness.state(input.sessionKey);
      const a = args.trim();
      switch (a) {
        case "":
        case "show":
        case "status":
          return s.goal ? `🎯 ${s.goal.text}${s.goal.paused ? " (paused)" : ""}, ${s.goal.turns} turn(s)${s.goal.criteria.length ? `\n${s.goal.criteria.map((c) => `- ${c}`).join("\n")}` : ""}` : "no goal";
        case "pause":
        case "resume":
          if (!s.goal) return "no goal";
          s.goal.paused = a === "pause";
          if (a === "resume") s.goal.turns = 0;
          return `goal ${a}d`;
        case "clear":
          s.goal = undefined;
          return "goal cleared";
      }
      s.goal = { text: a.replace(/^--\s*/, ""), criteria: [], paused: false, turns: 0 };
      return `🎯 goal set: ${s.goal.text}`;
    },
  },
  {
    name: "subgoal",
    help: "Add a criterion to the active goal | clear",
    run: async (args, input, ctx) => {
      const g = ctx.harness.state(input.sessionKey).goal;
      if (!g) return "no goal";
      if (args.trim() === "clear") {
        g.criteria = [];
        return "criteria cleared";
      }
      if (!args.trim()) return g.criteria.length ? g.criteria.map((c) => `- ${c}`).join("\n") : "no criteria";
      g.criteria.push(args.trim());
      return `criterion added (${g.criteria.length})`;
    },
  },
  { name: "heartbeat", aliases: ["hb"], help: "Recurring prompt when idle: every <interval> <prompt> | status | pause | resume | clear", run: recurringCommand("heartbeat") },
  {
    name: "nightly", admin: true, superadmin: true, help: "Nachtvorschläge und Bewertung: /nightly [JJJJ-MM-TT] [latest|open|self|shared|variant|unknown|blocked|all] [Seite] oder show <ID>",
    async run(args, input, ctx) {
      if (input.source !== "channel" || !ctx.harness.isAcceptingChannelInput(input) || !isOperatorInput(input, ctx.admins))
        return "⛔ Authenticated operator channel required.";
      return ctx.nightlyProposals?.(args) ?? "Nachtberichte nicht verfügbar.";
    },
  },
  {
    name: "jobs", admin: true, help: "Background jobs: /jobs [schedule <minutes> <task> | run <task> | show <id> | answer <id> <question-id> <text> | steer <id> <text> | start <id> | pause <id> | resume <id> | stop <id>]",
    async run(args, input, ctx) {
      if (input.source !== "channel" || !ctx.harness.isAcceptingChannelInput(input) || !isOperatorInput(input, ctx.admins))
        return "⛔ Authenticated operator channel required.";
      const store = ctx.harness.opts.executionStore;
      if (!store || !ctx.harness.opts.taskLifecycle?.explicitChatJobs) return "Background jobs unavailable.";
      const [action = ""] = args.trim().split(/\s+/, 1);
      const target = args.trim().slice(action.length).trim();
      if (action === "schedule") {
        const match = /^(\d+)[ \t]+([\s\S]+)$/.exec(target);
        if (!match) return "Use /jobs schedule <minutes> <task> (0–43200 minutes).";
        const job = await ctx.harness.admitConversationJob(input, match[2]!.trim(), Number(match[1]) * 60_000, "operator-schedule");
        return `Job ${job.id} scheduled for ${new Date(job.startAt).toISOString()}.`;
      }
      if (action === "run" && target) {
        await ctx.harness.enqueueBackgroundJob(input, target);
        return "Background job queued. Use /jobs to inspect its state.";
      }
      const ids = store.sessionTaskIds(input.sessionKey);
      const carriers = store.turnCarrierTaskIds(input.sessionKey);
      const jobs = store.tasks().filter(task => task.backgroundJob && !carriers.has(task.id) && ids.has(task.id));
      const describe = (job: typeof jobs[number]) => `${job.id} · ${ctx.harness.orderRuntime(job.id) ?? job.technical.state} · ${job.original.slice(0, 140)}`;
      if (!action) return jobs.slice(-20).map(describe).join("\n") || "No background jobs in this chat.";
      const [jobId, questionId] = target.split(/\s+/, 2);
      // Chat-turn carriers are deliberately hidden from the job list, but a
      // delivered worker question still needs its exact authenticated answer.
      const carrier = action === 'answer' && ids.has(jobId) && carriers.has(jobId) ? store.coreTask(jobId) : undefined;
      const job = jobs.find(job => job.id === jobId) ?? (carrier?.backgroundJob ? carrier : undefined);
      if (!job) return "Unknown background job in this chat.";
      const questions = ctx.harness.backgroundJobQuestions(input.sessionKey, job.id, job.generation);
      if (action === "steer") return ctx.harness.steerBackgroundJob(input, job.id, target.slice(jobId.length).trim());
      if (action === "show" && target === jobId) return [describe(job), job.technical.evidence,
        ...questions.map(execution => `${execution.question!.id} · ${execution.question!.text}`)].filter(Boolean).join("\n");
      if (action === "answer" && job.operatorStatus === "open" && questionId) {
        const matching = questions.filter(execution => execution.question?.id === questionId && (!carrier || execution.question.worker));
        const answer = target.slice(jobId.length).trimStart().slice(questionId.length).trim();
        if (matching.length !== 1 || !answer || answer.length > 8000) return "No matching open question, or invalid answer.";
        await store.answer(input.sessionKey, matching[0]!.id, questionId, answer, true, undefined, { id: job.id, generation: job.generation }, input.id);
        return "Answer saved; the background worker can resume.";
      }
      if (action === "pause" && target === jobId) return ctx.harness.pauseBackgroundJob(job.id);
      if (["start", "stop", "resume"].includes(action) && target === jobId) {
        if (job.operatorStatus !== "open") return "This job has ended.";
        const source = input.id ?? randomUUID();
        const request = `job:${createHash("sha256").update(source).digest("hex")}`;
        const result = await ctx.harness.operatorOrderControl(job.id, action === "stop" ? "stop" : "start", request, (input.sender ?? "operator").slice(0, 256), action === "start");
        if (action !== "stop") return result;
        await ctx.harness.operatorTaskDecision(job.id, "close", source, "Ended by operator", input.sessionKey);
        return `Job ended: ${job.id}`;
      }
      return "Use /jobs schedule <minutes> <task>, run <task>, show <id>, answer <id> <question-id> <text>, steer <id> <text>, start <id>, pause <id>, resume <id> or stop <id>.";
    },
  },
  { name: "loop", aliases: ["proactive"], help: "Re-run a prompt: [interval] <prompt> [--times N] | status | run | pause | resume | stop", run: recurringCommand("loop") },
  {
    name: "status",
    help: "Show installed versions, model and gateway configuration, session and operating settings",
    run: async (_a, input, ctx) => {
      const st = (await ctx.harness.sessionFor(input.sessionKey)).status();
      const observation = ctx.harness.observeSession(input.sessionKey);
      const inactivity = observation?.inactivityDiagnostic;
      return [
        `agent: ${ctx.agent} · runtime: ${ctx.harness.runtime.name}`,
        formatSoftwareVersions(readSoftwareVersions(BUILD_INFO, undefined, ctx.harness.channels.has("webui")), resolveLanguage(ctx.language?.get(), { kind: "system" })),
        `configured models: ${JSON.stringify(Object.fromEntries(Object.entries(ctx.modelSettings?.get() ?? {}).filter(([key]) => ["model", "thinking", "reviewModel", "reviewThinking", "hashtagModel"].includes(key))))}`,
        `gateways: ${[...ctx.harness.channels.keys()].join(", ") || "none"} · settings: ${JSON.stringify((() => {
          const config = ctx.gatewaySettings?.();
          const safe = (value?: Partial<import("./gateway-settings.js").GatewaySettings>) => ({ progress: value?.progress, statusReactions: value?.statusReactions, recoveryDiagnostics: value?.recoveryDiagnostics });
          return { ...safe(config), overrides: Object.fromEntries(Object.entries(config?.overrides ?? {}).map(([name, value]) => [name, safe(value)])) };
        })())}`,
        `session: ${st.sessionId}${st.busy ? " (busy)" : ""}`,
        ...(observation?.topicLabelingUnknown
          ? [`topic labeling: ${observation.topicLabelingUnknown} input(s) in flight or held with unknown outcome; not retried automatically`] : []),
        ...(inactivity
          ? [`last suspected inactivity: ${new Date(inactivity.observedAt).toISOString()} (silence is not proof; turn may have since settled)`] : []),
        `model: ${st.model ?? "default"} · reasoning: ${st.thinking ?? "default"}`,
        `messages: ${st.messages ?? "?"} · tokens in/out: ${st.tokens?.input ?? "?"}/${st.tokens?.output ?? "?"}`,
        `context: ${st.contextPercent !== undefined ? `${Math.round(st.contextPercent)}%` : "?"}`,
        `busy mode: ${ctx.harness.busyMode} · approvals: ${ctx.approvals.mode}${ctx.harness.paused ? " · PAUSED" : ""}`,
      ].join("\n");
    },
  },
  {
    name: "usage",
    aliases: ["tokens"],
    help: "Show current runtime-session tokens, cache usage and estimated USD cost (alias: /tokens)",
    run: async (_a, input, ctx) => {
      const st = (await ctx.harness.sessionFor(input.sessionKey)).status();
      const count = (n: number | undefined) => n !== undefined && Number.isFinite(n) && n >= 0 ? String(n) : "unknown";
      return [
        `usage: current runtime session ${st.sessionId}${st.busy ? " (busy; partial)" : ""}`,
        `model: ${st.model ?? "default"}`,
        `tokens in/out: ${count(st.tokens?.input)}/${count(st.tokens?.output)}`,
        `cache read/write: ${count(st.tokens?.cacheRead)}/${count(st.tokens?.cacheWrite)}`,
        `total tokens (including cache): ${count(st.tokens?.total)}`,
        `estimated cost USD: ${st.costUsd !== undefined && Number.isFinite(st.costUsd) && st.costUsd >= 0 ? st.costUsd.toFixed(6) : "unknown"}`,
        "Scope: this runtime session only; not account billing or parent/subagent totals. Handover/new sessions have separate counters. Provider/model pricing may be unavailable or zero.",
      ].join("\n");
    },
  },
  {
    name: "context",
    aliases: ["ctx"],
    help: "Show context window usage",
    run: async (_a, input, ctx) => {
      const st = (await ctx.harness.sessionFor(input.sessionKey)).status();
      return `context: ${st.contextPercent !== undefined ? `${Math.round(st.contextPercent)}%` : "unknown"} · messages: ${st.messages ?? "?"}${st.systemPrompt ? `\nsystem prompt: ${st.systemPrompt.characters} characters · ${st.systemPrompt.bytes} UTF-8 bytes (history/tool schemas excluded; no token estimate)` : ""}`;
    },
  },
  {
    name: "whoami",
    help: "Show your command access",
    run: async (_a, input, ctx) => `${input.sender ?? "unknown"}: ${isAdmin(ctx, input) ? await holdsSuperadmin(ctx, input) ? "superadmin" : "admin" : "user"}`,
  },
  {
    name: "sudo",
    aliases: ["superadmin"],
    admin: true,
    help: "Superadmin mode for 15 minutes in this conversation: /sudo <6-digit TOTP code> | off | status",
    run: async (args, input, ctx) => {
      const locale = noticeLocale(ctx, input);
      const arg = args.trim(), actor = sudoActor(input);
      if (!ctx.sudo || !await ctx.sudo.configured()) return message(locale, "sudo.unconfigured");
      // Only authentic operator channel input can elevate; the model cannot author such input.
      if (!ctx.harness.isAcceptingChannelInput(input) || !actor) return message(locale, "sudo.channelOnly");
      const time = (until: number) => new Date(until).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", ...(ctx.sudo?.timezone ? { timeZone: ctx.sudo.timezone } : {}) });
      if (arg === "off") { ctx.sudo.sessions.end(input.sessionKey, actor); return message(locale, "sudo.ended"); }
      if (!arg || arg === "status") {
        const until = await ctx.sudo.sessions.elevated(input.sessionKey, actor);
        return until ? message(locale, "sudo.active", { until: time(until) }) : message(locale, "sudo.inactive");
      }
      if (!/^\d{6}$/.test(arg)) return message(locale, "sudo.usage");
      const result = await ctx.sudo.sessions.elevate(input.sessionKey, actor, arg);
      if (result.ok) return message(locale, "sudo.active", { until: time(result.until) });
      return result.reason === "locked" ? message(locale, "sudo.locked", { until: time(result.until ?? Date.now()) }) : message(locale, "sudo.invalid");
    },
  },
  { name: "profile", help: "Show agent or select a chat routing profile: list | use NAME | reset", run: async (args, input, ctx) => {
    if (!args.trim()) return 'agent: '+ctx.agent+(ctx.matrix?.enabled()?' · '+ctx.matrix.command(input.sessionKey,'profile',''):'');
    if (!isOperatorInput(input,ctx.admins)||!ctx.matrix) return 'Operator profile management unavailable';
    return ctx.matrix.command(input.sessionKey,'profile',args);
  } },
  { name:'mode', help:'Chat inference: auto | confidential | frontier', run:async(args,input,ctx)=>{
    if (!isOperatorInput(input,ctx.admins)||!ctx.matrix)return 'Operator mode selection unavailable';
    return ctx.matrix.command(input.sessionKey,'mode',args);
  } },
  {
    name: "sethome",
    aliases: ["set-home"],
    help: "Set this chat as the home channel",
    admin: true,
    run: async (_a, input, ctx) => {
      if (!input.replyTo) return "this input has no chat address";
      ctx.harness.home = { channel: input.replyTo.channel, target: input.replyTo.target };
      return "🏠 home channel set";
    },
  },
  {
    name: "model",
    help: "Choose model (operator choice follows sessions/handovers), or <provider/model|reset> --global for instance defaults",
    run: async (args, input, ctx) => {
      const global = globalArgument(args);
      if (global !== undefined) return globalSetting("model", global, input, ctx);
      const ref = args.trim();
      let session;
      try { session = await ctx.harness.sessionFor(input.sessionKey); }
      catch (error) {
        const preference = ctx.operatorModelSelection;
        const previous = preference?.get?.().model;
        // An unavailable saved model must not prevent an authenticated operator
        // from replacing it. Never silently fall back for an ordinary prompt.
        if (!ref || !previous || !(error instanceof Error) || error.message !== `unknown model: ${previous}` ||
            !ctx.harness.isAcceptingChannelInput(input) || !isOperatorInput(input, ctx.admins) || !preference?.validateModel) throw error;
        await preference.validateModel(ref);
        await preference.set({ model: ref });
        session = await ctx.harness.sessionFor(input.sessionKey);
      }
      if (!ref) return `model: ${session.status().model ?? "default"}`;
      await session.setModel(ref);
      if (ctx.harness.isAcceptingChannelInput(input) && isOperatorInput(input, ctx.admins)) await ctx.operatorModelSelection?.set({ model: args.trim() });
      return `model: ${args.trim()}`;
    },
  },
  {
    name: "reasoning",
    help: "Session reasoning, or <level|reset> --global for instance defaults",
    run: async (args, input, ctx) => {
      const global = globalArgument(args);
      if (global !== undefined) return globalSetting("thinking", global, input, ctx);
      const session = await ctx.harness.sessionFor(input.sessionKey);
      if (!args.trim()) return `reasoning: ${session.status().thinking ?? "default"}`;
      await session.setThinking(args.trim());
      if (ctx.harness.isAcceptingChannelInput(input) && isOperatorInput(input, ctx.admins)) await ctx.operatorModelSelection?.set({ thinking: args.trim() });
      return `reasoning: ${args.trim()}`;
    },
  },
  {
    name: "review-model", help: "Instance reviewer model: <provider/model|reset>",
    run: (args, input, ctx) => globalSetting("reviewModel", args.trim(), input, ctx),
  },
  {
    name: "hashtag-model", help: "Instance metadata model: <provider/model|reset> (otherwise modelRoles.roles.basic, then Main of the scope; thinking off)",
    run: (args, input, ctx) => globalSetting("hashtagModel", args.trim(), input, ctx),
  },
  {
    name: "review-reasoning", help: "Instance reviewer reasoning: <level|reset>",
    run: (args, input, ctx) => globalSetting("reviewThinking", args.trim(), input, ctx),
  },
  {
    name: "personality",
    help: "Set a predefined personality (applies from /new) | none | list",
    run: async (args, _i, ctx) => {
      const a = args.trim();
      if (!a || a === "list") {
        const all = await ctx.personality.available();
        return `personality: ${ctx.personality.current ?? "none"}\navailable: ${all.join(", ") || "none"}`;
      }
      await ctx.personality.set(a === "none" ? undefined : a);
      return `personality: ${a} (applies on the next model call)`;
    },
  },
  {
    name: "busy",
    help: "Behaviour while working: queue|steer|interrupt|status",
    run: async (args, _i, ctx) => {
      const a = args.trim() as BusyMode | "status" | "";
      if (!a || a === "status") return `busy mode: ${ctx.harness.busyMode}`;
      if (!BUSY_MODES.includes(a as BusyMode)) return `usage: /busy ${BUSY_MODES.join("|")}`;
      ctx.harness.busyMode = a as BusyMode;
      return `busy mode: ${a}`;
    },
  },
  {
    name: "yolo",
    help: "on|off|status (default: status): skip manual tool approvals; does not bypass permissions or review",
    admin: true, superadmin: true,
    run: async (args, _i, ctx) => {
      const mode = args.trim();
      if (mode && !["on", "off", "status"].includes(mode)) return "usage: /yolo on|off|status";
      if (mode === "on") ctx.approvals.mode = "off";
      if (mode === "off") ctx.approvals.mode = "manual";
      return ctx.approvals.mode === "off" ? "YOLO on (manual tool approvals off)" : "YOLO off (manual tool approvals on)";
    },
  },
  {
    name: "approvals",
    help: "Tool approval details: off|manual [tool...] (same state as /yolo, not a separate mode)",
    admin: true, superadmin: true,
    run: async (args, _i, ctx) => {
      const [mode, ...tools] = args.trim().split(/\s+/).filter(Boolean);
      if (!mode) return `approvals: ${ctx.approvals.mode}${ctx.approvals.tools.length ? ` (${ctx.approvals.tools.join(", ")})` : ""}`;
      if (mode !== "off" && mode !== "manual") return "usage: /approvals off|manual [tool...]";
      ctx.approvals.mode = mode;
      ctx.approvals.tools = tools;
      return `approvals: ${mode}${tools.length ? ` (${tools.join(", ")})` : ""}`;
    },
  },
  {
    name: "approve",
    help: "Approve a pending command [id]",
    run: async (args, input, ctx) => decide(ctx, input, args.trim(), true),
  },
  {
    name: "deny",
    help: "Deny a pending command [id]",
    run: async (args, input, ctx) => decide(ctx, input, args.trim().split(/\s+/)[0] ?? "", false),
  },
  {
    name: "pause",
    help: "Pause all new work (emergency stop); '/pause off' resumes",
    admin: true,
    run: async (args, _i, ctx) => {
      if (args.trim() === "off") ctx.harness.resume();
      else ctx.harness.paused = true;
      return ctx.harness.paused ? "⏸️ paused" : "▶️ resumed";
    },
  },
  {
    name: "component",
    admin: true, superadmin: true,
    help: "Install plugin components into a read-only installation: status | list | install <name> [release|latest] [sha256=<hex>] [relay=<https-origin>] | remove <name>; takes effect after /restart",
    run: async (args, input, ctx) => {
      const components = ctx.components;
      if (!components) throw Error("Components unavailable");
      // Authentic operator channel input only (like /sudo): API, host and model-produced input cannot install code.
      if (!ctx.harness.isAcceptingChannelInput(input) || !isOperatorInput(input, ctx.admins)) return "⛔ authenticated admin only";
      const [action = "status", name, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const { COMPONENT_CATALOG } = await import("./components.js");
      if (action === "list") return Object.entries(COMPONENT_CATALOG).map(([id, entry]) => `${id}: ${entry.help}`).join("\n");
      if (action === "status") {
        const rows = await components.status();
        return `${components.enabled ? "" : "⛔ component installation is disabled in this installation\n"}${rows.length
          ? rows.map(row => `${row.name}: ${row.release} (${row.state}) sha256 ${row.sha256.slice(0, 16)}… — ${row.plugins.join(", ")}`).join("\n")
          : "No components installed."}`;
      }
      if (action === "remove" && name) return await components.remove(name) ? `✅ ${name} removed; /restart to unload it` : `${name} is not installed`;
      if (action !== "install" || !name) throw Error("usage: /component status | list | install <name> [release|latest] [sha256=<hex>] [relay=<https-origin>] | remove <name>");
      let release: string | undefined, sha256: string | undefined, relay: string | undefined;
      for (const part of rest) {
        if (part.startsWith("sha256=")) sha256 = part.slice(7).toLowerCase();
        else if (part.startsWith("relay=")) relay = part.slice(6);
        else if (!release) release = part;
        else throw Error(`Unexpected argument ${JSON.stringify(part)}`);
      }
      const installed = await components.install(name, { release, sha256, relay, by: sudoActor(input) ?? "operator" });
      return `✅ ${name} ${installed.release} installed (sha256 ${installed.sha256}). It loads after /restart; a component that fails to start is disabled automatically.`;
    },
  },
  {
    name: "config-overlay",
    admin: true, superadmin: true,
    help: "Release read-only configuration for agent overlays: status | allow <file> [key...] | revoke <file> [key...]",
    run: async (args, input, ctx) => {
      if (!ctx.configOverlays) throw Error("Configuration overlays unavailable");
      // Authentic operator channel input only (like /sudo): API, host and model-produced input cannot release.
      if (!ctx.harness.isAcceptingChannelInput(input) || !isOperatorInput(input, ctx.admins)) return "⛔ authenticated admin only";
      const [action = "status", file, ...keys] = args.trim().split(/\s+/).filter(Boolean);
      if (action === "status") {
        const rows = await ctx.configOverlays.status();
        return rows.length ? rows.map(row => `${row.file}: overlayable ${row.overlayable.join(", ")}; released ${row.released.join(", ") || "-"}; overlaid ${row.overlaid.join(", ") || "-"}`).join("\n")
          : "No configuration is overlayable in this installation (configOverlays is empty).";
      }
      if (!file || !["allow", "revoke"].includes(action)) throw Error("usage: /config-overlay status | allow <file> [key...] | revoke <file> [key...]");
      if (action === "allow") return `✅ ${file}: released for agent overlay: ${(await ctx.configOverlays.allow(file, keys, sudoActor(input) ?? "operator")).join(", ")}`;
      const remaining = await ctx.configOverlays.revoke(file, keys);
      return `✅ ${file}: ${remaining.length ? `still released: ${remaining.join(", ")}` : "no longer overlayable; installation values apply"}`;
    },
  },
  {
    name: "restart",
    aliases: ["reload"],
    help: "Fence new input, checkpoint work and restart within lifecycle.restartTimeoutSeconds (default 60s)",
    admin: true, superadmin: true,
    run: async (_a, input, ctx) => {
      reply(ctx, input, message(resolveLanguage(ctx.language?.get(), { kind: "system" }), "lifecycle.restarting"));
      await ctx.restart();
    },
  },
  // -- Tools & skills
  {
    name: "skills",
    help: "List skills (invoke with /<skill-name> [task])",
    run: async (args, _i, ctx) => {
      const q = args.trim().toLowerCase();
      const list = ctx.skills().filter((s) => !q || s.name.includes(q) || s.description.toLowerCase().includes(q));
      return list.length ? list.map((s) => `• /${s.name}: ${s.description.slice(0, 100)}`).join("\n") : "no skills";
    },
  },
  {
    name: "update",
    admin: true, superadmin: true,
    help: "Check and install updates; check downloads only; install activates a prepared update; status | apply [skills|cron|all] | idle-wait [<seconds>|<n>m|reset]",
    run: async (args, _input, ctx) => {
      const [action = "update", target = "all", ...extra] = args.trim().split(/\s+/).filter(Boolean);
      if (action === "idle-wait") {
        if (!ctx.updateIdleWait) throw Error("Update restart owner unavailable");
        if (extra.length) throw Error("usage: /update idle-wait [<seconds>|<n>m|reset]");
        if (args.trim().split(/\s+/).length > 1) {
          const raw = target.toLowerCase();
          const match = /^(\d+)(s|m)?$/.exec(raw);
          if (raw !== "reset" && !match) throw Error("usage: /update idle-wait [<seconds>|<n>m|reset] (0..3600 s)");
          await ctx.updateIdleWait.set(raw === "reset" ? undefined : Number(match![1]) * (match![2] === "m" ? 60 : 1));
        }
        const { seconds, source, requireIdle } = ctx.updateIdleWait.get();
        if (requireIdle) return `Update restart requires idle; ${seconds} s is a warning threshold (${source})${ctx.updateIdleWait.pending() ? "; a prepared update is waiting now" : ""}.`;
        return `Update restart waits at most ${seconds} s for no running turn (${source})${ctx.updateIdleWait.pending() ? "; a prepared update is waiting now" : ""}.`;
      }
      if (["update", "check", "install"].includes(action) || (action === "status" && ["software", "all"].includes(target))) {
        if (!["software", "all"].includes(target) || extra.length) throw Error("usage: /update status|check|install [software]");
        if (!ctx.softwareUpdates) throw Error("Native lifecycle owner unavailable");
        const result = await ctx.softwareUpdates(action as "status" | "check" | "install" | "update");
        return `${result.phase}: ${result.detail}${result.requestId ? ` (request ${result.requestId})` : ""}`;
      }
      if (!ctx.updater) throw Error("Overlay updater unavailable");
      if (!["status", "apply"].includes(action) || !["skills", "cron", "all"].includes(target) || extra.length) throw Error("usage: /update status|apply [skills|cron|all]");
      const results = await ctx.updater.run(action as "status" | "apply", target === "all" ? ["skills", "cron"] : [target as "skills" | "cron"]);
      if (ctx.softwareUpdates && action === "status" && target === "all") {
        const software = await ctx.softwareUpdates("status");
        return [`software: ${software.phase} — ${software.detail}`,
          ...results.filter(r => r.component === "skills" || r.component === "cron").map(r => `${r.component}: ${r.status} — ${r.detail}`)].join("\n");
      }
      return results.map(r => `${r.component}: ${r.status} — ${r.detail}`).join("\n");
    },
  },
  {
    name: "reload-models",
    aliases: ["reload_models"],
    admin: true, superadmin: true,
    help: "Reload provider/model configuration; preserve model choices and update idle sessions at their next turn",
    run: async (_a, _i, ctx) => {
      if (!ctx.harness.runtime.reloadModels) throw Error("This runtime does not support model catalog reload");
      await ctx.harness.runtime.reloadModels();
      const queued = await ctx.harness.retryTopicLabels();
      return `Model catalog reloaded; existing model selections are preserved and refreshed on their next turn. ${queued} queued topic-label retry/retries released.`;
    },
  },
  {
    name: "mcp",
    admin: true, superadmin: true,
    help: "Manage MCP servers, connections, tools and OAuth: /mcp help",
    run: async (args, input, ctx) => {
      const locale = resolveLanguage(ctx.language?.get(), { kind: "system" });
      if (!ctx.mcp) return message(locale, "mcp.unavailable");
      const op = {
        language: locale,
        owner: JSON.stringify([input.replyTo?.channel ?? "console", input.replyTo?.target ?? "local", input.replyTo?.thread ?? null, input.sender ?? "console:local", input.sessionKey]),
        cwd: ctx.cwdFor?.(input.sessionKey) ?? process.cwd(),
        notify: (text: string) => ctx.harness.post(input, text),
        ui: input.replyTo?.channel === "console" && input.sessionKey === (ctx.localSessionKey?.() ?? "console:local") ? ctx.pluginUI?.() : undefined,
      };
      try { return args.trim() ? await ctx.mcp.execute(args, op) : await ctx.mcp.menu(op); }
      catch (error) { return error instanceof McpUserError ? error.message : message(locale, "mcp.failure"); }
    },
  },
  {
    name: "reload-skills",
    aliases: ["reload_skills", "reload-mcp", "reload_mcp"],
    help: "Re-scan skills; reload session resources/MCP before each session's next turn",
    run: async (_a, _i, ctx) => {
      await ctx.reloadSkills();
      await ctx.harness.runtime.reload();
      return `🔄 ${ctx.skills().length} skill(s); session resource/MCP reload scheduled for the next turn`;
    },
  },
  {
    name: "cron",
    help: "Scheduled jobs: list | run <name> | pause <name> | resume <name> | reload | language <name> <BCP-47 tag|reset>",
    run: async (args, input, ctx) => {
      const locale = resolveLanguage(ctx.language?.get(), { kind: "system" });
      if (!ctx.scheduler) return message(locale, "cron.noScheduler");
      const [sub, ...rest] = args.trim().split(/\s+/);
      const name = rest.join(" ");
      if (!sub || sub === "list") {
        const jobs = ctx.scheduler.list();
        return jobs.length ? jobs.map((j) => `• ${j.name} [${j.schedule}] ${j.enabled ? message(locale, "cron.next", { next: j.next ?? "?" }) : message(locale, "cron.paused")}`).join("\n") : message(locale, "cron.empty");
      }
      if (sub === "reload") {
        await ctx.scheduler.load();
        return message(locale, "cron.reloaded", { count: ctx.scheduler.jobs.length });
      }
      if (!isAdmin(ctx, input)) return message(locale, "command.adminOnly");
      if (sub === "language") {
        if (!ctx.language) return message(locale, "language.unavailable");
        const jobName = rest.slice(0, -1).join(" "), raw = rest.at(-1);
        if (!ctx.scheduler.find(jobName) || !raw) return message(locale, "language.help");
        let tag: string | undefined;
        try { tag = raw === "reset" ? undefined : languageTag(raw); } catch { return message(locale, "language.invalid"); }
        await ctx.language.update(current => {
          current.jobs = { ...current.jobs };
          if (tag) current.jobs[`cron:${jobName}`] = tag; else delete current.jobs[`cron:${jobName}`];
          return current;
        });
        return message(resolveLanguage(ctx.language.get(), { kind: "system" }), "language.changed");
      }
      const job = ctx.scheduler.find(name);
      if (!job) return message(locale, "cron.unknown", { name });
      if (sub === "run") {
        await ctx.scheduler.runJob(job, true);
        return message(locale, "cron.triggered", { name });
      }
      if (sub === "pause" || sub === "resume") {
        ctx.scheduler.setEnabled(name, sub === "resume");
        return message(locale, sub === "pause" ? "cron.pauseResult" : "cron.resumeResult", { name });
      }
      return message(locale, "cron.usage");
    },
  },
  // -- Info
  {
    name: "help",
    aliases: ["commands"],
    help: "Show Hayate Agent commands and registered plugin commands",
    run: async (_args, _input, ctx) => {
      const commands = [
        ...COMMANDS.map((c) => ({ ...c, origin: "Hayate Agent" })),
        ...[...(ctx.pluginCommands?.values() ?? [])].filter(c => !piReloadHelpers.has(c.name)).map((c) => ({ ...c, aliases: undefined, origin: "Plugin" })),
      ].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const group = (admin: boolean) => commands.filter((c) => Boolean(c.admin) === admin)
        .map((c) => `/${c.name}${c.aliases?.length ? ` (${c.aliases.map((a) => `/${a}`).join(" ")})` : ""}${c.admin ? " [admin]" : ""} [${c.origin}]: ${c.name === "language" && c.origin === "Hayate Agent" ? message(resolveLanguage(ctx.language?.get(), { kind: "system" }), "language.listing") : c.help}`).join("\n");
      return `Hayate Agent commands ([admin] requires administrator access):\n\nGeneral commands:\n${group(false)}\n\nAdmin commands:\n${group(true)}`;
    },
  },
  { name: "harness", help: "Locate built-in Hayate Agent customization/development guide", run: async () => `Hayate Agent development guide: ${developmentGuide}\nRead this guide before changing Hayate Agent. Identity/voice, tools and models are configurable; native plugins support commands/channels/model tools/text panels/lifecycle (see plugins.md); interactive plugin dialogs are available locally; automatic runtime promotion remains planned.` },
  { name: "version", help: "Show installed Core, Plugins and local Web versions", run: async (_a, _i, ctx) => `Hayate Agent ${VERSION} (runtime: ${ctx.harness.runtime.name})\n${formatSoftwareVersions(readSoftwareVersions(BUILD_INFO, undefined, ctx.harness.channels.has("webui")), resolveLanguage(ctx.language?.get(), { kind: "system" }))}` },
];

const BY_NAME = new Map<string, Command>();
for (const c of COMMANDS) for (const n of [c.name, ...(c.aliases ?? [])]) BY_NAME.set(n, c);
export const builtinCommandNames = [...BY_NAME.keys()];

function isAdmin(ctx: CommandContext, input: Inbound): boolean {
  if (input.literal) return false;
  // The attached local terminal is trusted independently of remote identity lists.
  if (operatorSurface(input)) return true;
  if (ctx.admins.length === 0) return ctx.openAdmin !== false;
  return !!input.sender && ctx.admins.includes(input.sender);
}

function mayApprove(ctx: CommandContext, input: Inbound): boolean {
  if (operatorSurface(input)) return true;
  if (ctx.approvers?.length) return !!input.sender && ctx.approvers.includes(input.sender);
  return isAdmin(ctx, input);
}

async function decide(ctx: CommandContext, input: Inbound, id: string, ok: boolean): Promise<string> {
  if (!mayApprove(ctx, input)) return "⛔ not an approver";
  const pending = [...ctx.harness.approvals.values()].filter((p) => (id ? p.id === id : p.sessionKey === input.sessionKey));
  if (!pending.length) return "nothing pending";
  const p = pending[0];
  ctx.harness.approvals.delete(p.id);
  p.resolve(ok);
  return ok ? `✅ approved ${p.tool}` : `❌ denied ${p.tool}`;
}

/** Parse "/name args". Returns undefined for non-commands. */
export function parseCommand(text: string): { name: string; args: string } | undefined {
  const m = /^\/([a-zA-Z][\w-]*)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1].toLowerCase(), args: m[2] ?? "" } : undefined;
}

// Private Pi transport controls are neither model input nor authority to restart Hayate.
const piReloadHelpers = new Set(["webui-rpc-reload", "webui-reload-runtime"]);

function registeredCommand(ctx: CommandContext, name: string) {
  const builtin = BY_NAME.get(name);
  return builtin ? { builtin, plugin: undefined } : { builtin: undefined, plugin: ctx.pluginCommands?.get(name) };
}

/** Install the command layer on a harness. Unknown /words fall through to the agent. */
export function installCommands(ctx: CommandContext): void {
  ctx.harness.commandCatalog = async input => {
    if (input.literal || input.source === "api" || input.source === "host") return [];
    const names = new Set([...BY_NAME.keys(), ...(ctx.pluginCommands?.keys() ?? [])]);
    const admin = isAdmin(ctx, input);
    const entries: Awaited<ReturnType<NonNullable<typeof ctx.harness.commandCatalog>>> = [];
    for (const name of names) {
      if (piReloadHelpers.has(name)) continue;
      const { builtin, plugin } = registeredCommand(ctx, name);
      const command = builtin ?? plugin;
      if (command && (!command.admin || admin) && parseCommand(`/${name}`)?.name === name) {
        if (name === 'mode' && builtin && isOperatorInput(input,ctx.admins) && ctx.matrix?.enabled()) {
          const {mode,profile}=ctx.matrix.selection(input.sessionKey);
          // Same per-chat readback as Pi; older dashboards read only the description.
          const state={mode,profile,manual:false};
          entries.push({name, description: command.help + ' [mode='+mode+' profile='+(profile??'')+' manual=false]', matrixState:state});
        } else entries.push({ name, description: command.help });
      }
    }
    await ctx.reloadSkills();
    for (const skill of ctx.skills()) {
      if (piReloadHelpers.has(skill.name) || names.has(skill.name) || parseCommand(`/${skill.name}`)?.name !== skill.name) continue;
      names.add(skill.name);
      entries.push({ name: skill.name, description: skill.description, kind: "skill" });
    }
    return entries;
  };
  ctx.harness.operatorBudgetActorAllowed = actor => isOperatorActor(actor, ctx.admins, channel => ctx.harness.channels.get(channel)?.operatorSender);
  ctx.harness.commandHandler = async (input) => {
    const reset = naturalBudgetReset(input.text);
    const resetActor = input.replyTo?.channel === "console" ? "console:local" : `${input.replyTo?.channel}:${input.sender}`;
    if (reset && (!reset.simple || !!reset.taskId || ctx.harness.hasBudgetHeldTask(input.sessionKey, reset.taskId) || ctx.harness.hasBudgetGrantForInput(input, resetActor))) {
      // No openAdmin fallback: only an actual channel accept with identified admin provenance.
      if (!ctx.harness.isAcceptingChannelInput(input) || !isOperatorInput(input, ctx.admins)) {
        reply(ctx, input, "Budget reset failed because an authenticated operator channel is required.");
        return true;
      }
      try {
        reply(ctx, input, await ctx.harness.requestNaturalBudgetReset(input,
          resetActor, reset.taskId));
      } catch (error) {
        reply(ctx, input, `Budget reset failed because ${error instanceof Error ? error.message : String(error)}`);
      }
      return true;
    }
    const parsed = parseCommand(input.text);
    if (!parsed) return false;
    if (piReloadHelpers.has(parsed.name)) {
      reply(ctx, input, message(resolveLanguage(ctx.language?.get(), { kind: "system" }), "command.piReloadHelper"));
      return true;
    }
    const { builtin: cmd, plugin } = registeredCommand(ctx, parsed.name);
    const reportProgress = commandReporter(cmd?.name ?? plugin?.name ?? parsed.name, event => {
      if (input.replyTo && input.source === "channel")
        ctx.harness.channels.get(input.replyTo.channel)?.commandStatus?.(input.replyTo, event);
    });
    if (!cmd) {
      if (plugin) {
        if (plugin.admin && !isAdmin(ctx, input)) reply(ctx, input, message(resolveLanguage(ctx.language?.get(), { kind: "system" }), "command.adminOnly"));
        else {
          try {
            reportProgress("Plugin");
            const text = await plugin.run(parsed.args, { reportProgress, sessionKey: input.sessionKey, sender: input.sender, inputId: input.id, operatorSeq: input.operatorSeq, source: input.source,
              operatorAuthorized: ctx.harness.isAcceptingChannelInput(input) && isOperatorInput(input, ctx.admins), cwd: ctx.cwdFor?.(input.sessionKey),
              chatSurface: input.source === "channel" && input.operatorSurface === true,
              ui: input.replyTo?.channel === "console" && input.sessionKey === (ctx.localSessionKey?.() ?? "console:local") ? ctx.pluginUI?.() : undefined });
            reportProgress("Handler returned", "completed");
            if (text) reply(ctx, input, text);
          } catch { reportProgress("Plugin error", "failed"); reply(ctx, input, `⚠️ /${plugin.name}: plugin command failed (details withheld)`); }
        }
        return true;
      }
      // Operational and inspection commands must remain available even when
      // content verification fails. Only skill resolution needs discovery here.
      await ctx.reloadSkills();
      const skill = ctx.skills().find((s) => s.name === parsed.name);
      if (!skill) return false;
      await ctx.harness.enqueueChannel({ ...input, text: skillInvocationPrompt(skill, parsed.args) });
      return true;
    }
    let out: string | void;
    if (cmd.admin && !isAdmin(ctx, input)) out = message(resolveLanguage(ctx.language?.get(), { kind: "system" }), "command.adminOnly");
    else if (cmd.superadmin && !await holdsSuperadmin(ctx, input)) out = message(resolveLanguage(ctx.language?.get(), { kind: "system" }), "sudo.required", { command: cmd.name });
    else {
      try {
        reportProgress("Command");
        out = await cmd.run(parsed.args, input, ctx);
        // Only the handler has settled; any queued work has its own lifecycle.
        reportProgress("Handler returned", "completed");
      } catch (err) {
        reportProgress("Command error", "failed");
        out = cmd.name === "cron" ? message(resolveLanguage(ctx.language?.get(), { kind: "system" }), "command.failure", { name: cmd.name })
          : `⚠️ /${cmd.name}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    if (out) reply(ctx, input, out);
    return true;
  };
}
