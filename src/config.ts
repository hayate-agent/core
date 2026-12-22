import { validIdleRestartWaitSeconds } from "./idle-restart.js";
import { validateHashtagConfig, type HashtagConfig } from "./hashtag-config.js";
import { RETIRED_SESSION_SCOPE } from "./task-lifecycle.js";
import { validateLanguagePolicy } from "./language.js";
import { validateLocalModelScheduling, type LocalModelScheduling } from "./local-model-admission.js";
import { readFile } from "node:fs/promises";
import { agentHome, configurationFile } from "./product-paths.js";
import { validateConfigOverlayPolicy } from "./config-overlays.js";
import { validateComponentPolicy } from "./components.js";
import { validateSingleOperatorHistory, type SingleOperatorHistory } from "./history-ownership.js";
import path from "node:path";
import { parse } from "yaml";
import { validateGatewayConfig, type GatewayConfig } from "./gateway-settings.js";
import { pruningPolicy } from "./tool-result-pruning.js";
import { contextPolicy } from "./context-maintenance.js";
import { memoryConfig, type MemoryConfig } from "./memory.js";
import { reviewConfig } from "./review-config.js";
import { validateWasmTools } from "./wasm-tools.js";
import { validateWorkerPin, validateModelRoles, type ModelRoles } from "./model-roles.js";
import { dispatcherConfig } from "./dispatcher-config.js";
import { modelRetryPolicy } from "./model-retry.js";
import { softwareUpdatePolicy, type SoftwareUpdateConfig } from "./software-updates.js";

export interface ReviewConfig {
  enabled: boolean;
  shellGuard: boolean;
  scope: { mode: "risk" | "all"; nonBlockingPaths: string[]; requiredPaths: string[] };
  model?: string;
  thinking: string;
  maxTurns: number;
  mandatory: { local: boolean; publish: boolean; merge: boolean };
  /** Branch/PR merge-base; default uses upstream merge-base or HEAD before local work. */
  baseRef?: string;
}

export interface HarnessConfig {
  activity?: import("./activity.js").ActivityPolicy;
  /** Agent identity key (e.g. "example-agent"). */
  agent: string;
  /** Harness home: sessions, state, persona files. */
  home: string;
  /** Working directory for tools. */
  cwd: string;
  timezone: string;
  model?: string;
  thinking?: string;
  /** Startup-owned opt-in concurrency for explicitly local model refs. */
  localModelScheduling?: LocalModelScheduling[];
  /** Trusted local startup engine module; selects policy and tools together. */
  reviewEngine?: string;
  contextStrategy?: string;
  completionStrategy?: string;
  nightlyStrategy?: string;
  review?: Partial<Omit<ReviewConfig, "mandatory" | "scope">> & { mandatory?: Partial<ReviewConfig["mandatory"]>; scope?: Partial<ReviewConfig["scope"]> };
  /** Literal tool names exposed to the model; omitted = runtime defaults, [] = no tools. */
  tools?: string[];
  /** Trusted local ESM plugin paths, relative to Harness home or absolute. */
  plugins?: string[];
  /** Enable the bundled Work Items plugin (default true). */
  workItems?: boolean;
  /** Installation-owned: top-level keys of plugin configuration files (in home) that a superadmin may
   * release for agent overlays (/config-overlay). Absent: nothing is overlayable. Read at startup. */
  configOverlays?: import("./config-overlays.js").ConfigOverlayPolicy;
  /** Operator-installed plugin components (`/component`, superadmin). Default enabled, official sources. */
  components?: import("./components.js").ComponentPolicy;
  /** Models that accept reasoning_effort "none" for thinking "off" turns; merged with HAYATE_AGENT_REASONING_EFFORT_NONE_MODELS at the runtime call site. */
  reasoningEffortNoneModels?: string[];
  /** Trusted tool-only ESM modules with explicit generation replacement. */
  reloadableToolPlugins?: string[];
  /** Opt-in entry-file checks before working turns. */
  autoReloadToolPlugins?: boolean;
  /** Startup-selected output retention/processing implementation. */
  reportProcessing?: string;
  /** Restricted no-import WebAssembly tool modules; no WASI or host capabilities. */
  wasmTools?: import("./wasm-tools.js").WasmToolConfig[];
  protectedContent?: import("./protected-content.js").ProtectedContentConfig;
  skillUpdateSource?: import("./skill-updates.js").SkillUpdateSource;
  /** Trusted plugin binding; reference only, never inline credentials. */
  typeSafeDecisions?: import("./builtin-plugins/typesafe-api-plugin.js").TypeSafeAPIConfig & { minConfidence?: number };
  /** Infrastructure-owned semantic continuation grants, keyed by exact conversation. */
  completionCheck?: { provider?: string | false; authorizations?: Record<string, import("./completion-check.js").CompletionAuthorization>; timeoutMs?: number };
  /** No invented default inactivity period; explicit operator policy only. */
  taskLifecycle?: { explicitChatJobs?: boolean; inactivityMs?: number; parkedJobMs?: number; retiredSessions?: string[] };
  /** Exponential backoff for transient upstream model errors; see src/model-retry.ts. */
  modelRetry?: Partial<import("./model-retry.js").ModelRetryPolicy>;
  /** Explicit installation review selections, before normalization adds defaults. */
  reviewOverrides?: { model?: string; thinking?: string };
  modelRoles?: ModelRoles;
  hashtag?: HashtagConfig;
  dispatcher?: Partial<import("./dispatcher-config.js").DispatcherConfig>;
  retainedWorkerRoles?: Record<string, Record<import('./model-roles.js').Complexity, import('./model-roles.js').WorkerPin>>;
  sessions?: { provider: string; options?: unknown };
  /** Installation-owned assertion; never inferred from cwd, prose or tool input. */
  singleOperatorHistory?: SingleOperatorHistory;
  compaction?: { strategy: string };
  contextMaintenance?: Partial<import("./context-maintenance.js").ContextPolicy>;
  /** idleWaitSeconds: maximum wait for an idle moment before an automatic update restart (0..3600, default 300). */
  updates?: { idleWaitSeconds?: number };
  /** maxShellSleepSeconds: longest literal sleep/poll a shell command may block a turn
   * (0..3600, default 60; 0 disables the guard). Longer waits belong in background jobs. */
  waits?: { maxShellSleepSeconds?: number };
  /** Ledger storage engine: "partitioned-json" (default) or a connector module (path relative
   * to home or file: URL exporting createLedgerBackend, e.g. Plugins' ledger-sqlite).
   * Switching migrates at the first commit after restart. */
  storage?: { engine?: string; activeLimitMiB?: number; hostJournal?: boolean };
  toolResultPruning?: Partial<import("./tool-result-pruning.js").PruningPolicy>;
  gateways?: GatewayConfig;
  memory: MemoryConfig;
  /** Enable configured MCP servers; credentials and server definitions stay outside product code. */
  mcp?: { enabled: boolean };
  language?: import("./language.js").LanguagePolicy;
  persona: {
    /** Identity file (Hermes-compatible). */
    soul: string;
    /** Personality / tone file. */
    voice: string;
    /** Named personalities selectable via /personality, file per name. */
    personalitiesDir: string;
    /** Explicit trusted Markdown instruction paths, in order (not technical configuration). */
    overlays?: string[];
    /** Direct Markdown children are composed in filename order. Legacy profiles stay separate. */
    overlaysDir?: string;
  };
  skills: {
    /** Extra skill dirs in addition to PI's global/project discovery. */
    paths: string[];
    /** Skill-metadata injection mode: 'auto' (inject once per session, cached), 'lazy' (none; discover via plugin_skill_search), 'off' (none). */
    context?: "auto" | "lazy" | "off";
    /** Installation-only opt-in. Never enabled by model-writable local settings. */
    adaptive?: boolean;
  };
  cron: {
    /** Hermes-compatible jobs.yaml; optional. */
    jobsFile?: string;
  };
  loop: {
    /** Idle tick of the main loop in ms (heartbeats, goals, loops are checked on each tick). */
    tickMs: number;
    busyMode: "queue" | "steer" | "interrupt";
    /** On SIGTERM / restart: wait this long for in-flight turns, then abort (Hermes restart_drain_timeout). */
    drainSeconds: number;
    /** Release the live runtime of a conversation idle this long (ms, 0 = never; default 30 min). */
    idleSessionReleaseMs?: number;
  };
  /** Total checkpoint/stop deadline shared by all owners, including cleanup. */
  lifecycle?: { restartTimeoutSeconds: number; agentRestart?: boolean };
  /** Startup-trusted native source update policy; not a model-writable setting. */
  softwareUpdates?: SoftwareUpdateConfig;
  /** Retired (no update gate or advisory any more). Still accepted and ignored so existing hayate-agent.yaml files load. */
  pairQualification?: unknown;
  /** Container memory guard: kill the largest child above this % of the cgroup limit; 0 = off. */
  memoryGuard: { percent: number };
  /** Rule precedence over SOUL.md/VOICE.md: "off" (persona wins, default), "operator" (operator rules win),
   * "superadmin" (only superadmin-level rules win; without configured superadmin authentication every operator holds it). */
  rules?: { soulPrecedence: import("./operator-rules.js").SoulPrecedence };
  /** Senders allowed to run privileged commands (/approve, /pause, /restart, /yolo ...). Empty = everyone. */
  admins: string[];
  /** Who may /approve, /deny (and react on Matrix). Empty: MATRIX_APPROVAL_APPROVERS, else admins. */
  approvers: string[];
  /** Home address for cron output and notices (/sethome). */
  home_address?: { channel: string; target: string };
}

function systemTimezone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone && zone !== "Etc/Unknown" ? zone : "UTC";
}

export function defaultConfig(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  if (overrides.language !== undefined) validateLanguagePolicy(overrides.language);
  if (overrides.localModelScheduling !== undefined) validateLocalModelScheduling(overrides.localModelScheduling);
  if (overrides.tools !== undefined && (!Array.isArray(overrides.tools) ||
      overrides.tools.some((name) => typeof name !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(name)))) {
    throw new Error("tools must be an array of literal tool names (or [] for no tools)");
  }
  if (overrides.workItems !== undefined && typeof overrides.workItems !== "boolean") throw Error("workItems must be a boolean");
  if (overrides.plugins !== undefined && (!Array.isArray(overrides.plugins) || overrides.plugins.some((p) => typeof p !== "string" || !p.trim()))) {
    throw new Error("plugins must be an array of local module paths");
  }
  if (overrides.reloadableToolPlugins !== undefined && (!Array.isArray(overrides.reloadableToolPlugins) || overrides.reloadableToolPlugins.some(p => typeof p !== "string" || !p.trim()))) {
    throw Error("reloadableToolPlugins must be an array of local module paths");
  }
  if (overrides.reasoningEffortNoneModels !== undefined && (!Array.isArray(overrides.reasoningEffortNoneModels) || overrides.reasoningEffortNoneModels.length > 20 ||
      overrides.reasoningEffortNoneModels.some((ref) => typeof ref !== "string" || !ref || ref.length > 200 || !/^[^/\s]+\/[^\s]+$/.test(ref)))) {
    throw Error("reasoningEffortNoneModels must be an array of 'provider/model' refs");
  }
  if (overrides.reportProcessing !== undefined && (typeof overrides.reportProcessing !== "string" || !/^[a-z][a-z0-9_-]*$/.test(overrides.reportProcessing))) throw Error("Invalid reportProcessing");
  if (overrides.autoReloadToolPlugins !== undefined && typeof overrides.autoReloadToolPlugins !== "boolean") throw Error("autoReloadToolPlugins must be a boolean");
  if (overrides.taskLifecycle?.explicitChatJobs !== undefined && typeof overrides.taskLifecycle.explicitChatJobs !== "boolean")
    throw Error("taskLifecycle.explicitChatJobs must be a boolean");
  if (overrides.taskLifecycle?.inactivityMs !== undefined && (!Number.isSafeInteger(overrides.taskLifecycle.inactivityMs) || overrides.taskLifecycle.inactivityMs < 60000)) throw Error("taskLifecycle.inactivityMs must be an integer >= 60000");
  if (overrides.taskLifecycle?.parkedJobMs !== undefined && (!Number.isSafeInteger(overrides.taskLifecycle.parkedJobMs) || overrides.taskLifecycle.parkedJobMs < 60000)) throw Error("taskLifecycle.parkedJobMs must be an integer >= 60000");
  if (overrides.taskLifecycle?.retiredSessions !== undefined && (!Array.isArray(overrides.taskLifecycle.retiredSessions) || overrides.taskLifecycle.retiredSessions.length > 64 ||
      overrides.taskLifecycle.retiredSessions.some(scope => typeof scope !== "string" || !RETIRED_SESSION_SCOPE.test(scope))))
    throw Error("taskLifecycle.retiredSessions must be up to 64 exact conversation scopes like 'api:paperclip' (channel:name)");
  if (overrides.completionCheck?.provider !== undefined && overrides.completionCheck.provider !== false &&
      (typeof overrides.completionCheck.provider !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(overrides.completionCheck.provider))) throw Error("Invalid completionCheck.provider");
  if (overrides.completionCheck?.timeoutMs !== undefined && (!Number.isSafeInteger(overrides.completionCheck.timeoutMs) ||
      overrides.completionCheck.timeoutMs < 1000 || overrides.completionCheck.timeoutMs > 120000)) throw Error("completionCheck.timeoutMs must be between 1000 and 120000 milliseconds");
  if (overrides.typeSafeDecisions?.minConfidence !== undefined && (typeof overrides.typeSafeDecisions.minConfidence !== "number" ||
      !Number.isFinite(overrides.typeSafeDecisions.minConfidence) || overrides.typeSafeDecisions.minConfidence < 0.5 || overrides.typeSafeDecisions.minConfidence > 0.9)) throw Error("typeSafeDecisions.minConfidence must be between 0.5 and 0.9");
  if (overrides.modelRoles !== undefined) validateModelRoles(overrides.modelRoles);
  validateHashtagConfig(overrides.hashtag);
  validateConfigOverlayPolicy(overrides.configOverlays);
  validateComponentPolicy(overrides.components);
  dispatcherConfig(overrides.dispatcher);
  if (overrides.retainedWorkerRoles !== undefined) {
    const entries = Object.entries(overrides.retainedWorkerRoles);
    if (!overrides.retainedWorkerRoles || Array.isArray(overrides.retainedWorkerRoles) || entries.length > 64) throw Error('Invalid retained worker policy');
    for (const [id, roles] of entries) {
      if (!/^[a-f0-9-]{36}$/.test(id) || Object.keys(roles).sort().join(',') !== 'high,medium,simple') throw Error('Invalid retained worker roles');
      for (const pair of Object.values(roles)) validateWorkerPin(pair);
    }
  }
  validateWasmTools(overrides.wasmTools ?? []);
  if (overrides.mcp !== undefined && (overrides.mcp === null || typeof overrides.mcp !== "object" || typeof overrides.mcp.enabled !== "boolean")) {
    throw new Error("mcp.enabled must be a boolean");
  }
  validateSingleOperatorHistory(overrides.singleOperatorHistory);
  if (overrides.sessions !== undefined && (!overrides.sessions || typeof overrides.sessions.provider !== "string" || !/^[a-z][a-z0-9_-]*$/.test(overrides.sessions.provider))) throw new Error("Invalid sessions.provider");
  if (overrides.compaction !== undefined && (!overrides.compaction || typeof overrides.compaction.strategy !== "string" || !/^[a-z][a-z0-9_-]*$/.test(overrides.compaction.strategy))) throw new Error("Invalid compaction.strategy");
  const loop = { tickMs: 15_000, busyMode: "queue" as const, drainSeconds: 60, ...overrides.loop };
  if (!Number.isInteger(loop.tickMs) || loop.tickMs < 1 || loop.tickMs > 2_147_483_647) {
    throw new Error("loop.tickMs must be an integer between 1 and 2147483647 milliseconds");
  }
  if (!Number.isFinite(loop.drainSeconds) || loop.drainSeconds < 0 || loop.drainSeconds > 3600) throw Error("loop.drainSeconds must be between 0 and 3600");
  if (loop.idleSessionReleaseMs !== undefined && (!Number.isSafeInteger(loop.idleSessionReleaseMs) || loop.idleSessionReleaseMs !== 0 && loop.idleSessionReleaseMs < 60_000))
    throw Error("loop.idleSessionReleaseMs must be 0 (never) or an integer >= 60000");
  softwareUpdatePolicy(overrides.softwareUpdates);
  if (overrides.lifecycle !== undefined && (!overrides.lifecycle || typeof overrides.lifecycle !== "object" || Array.isArray(overrides.lifecycle) ||
      Object.keys(overrides.lifecycle).some(key => !["restartTimeoutSeconds", "agentRestart"].includes(key)) ||
      (overrides.lifecycle.agentRestart !== undefined && typeof overrides.lifecycle.agentRestart !== "boolean"))) throw Error("Invalid lifecycle configuration");
  const lifecycle = { restartTimeoutSeconds: 60, agentRestart: false, ...overrides.lifecycle };
  if (!Number.isInteger(lifecycle.restartTimeoutSeconds) || lifecycle.restartTimeoutSeconds < 1 || lifecycle.restartTimeoutSeconds > 3600) throw Error("lifecycle.restartTimeoutSeconds must be an integer between 1 and 3600");
  if (overrides.rules !== undefined && (!overrides.rules || typeof overrides.rules !== "object" || Array.isArray(overrides.rules) ||
      Object.keys(overrides.rules).some(key => key !== "soulPrecedence") || !["off", "operator", "superadmin"].includes(overrides.rules.soulPrecedence)))
    throw Error('rules.soulPrecedence must be "off", "operator" or "superadmin"');
  reviewConfig(overrides.review); // validate before startup
  if (overrides.reviewEngine !== undefined && (typeof overrides.reviewEngine !== "string" || !overrides.reviewEngine.trim() || overrides.reviewEngine.length > 2000)) throw Error("Invalid reviewEngine");
  if (overrides.contextStrategy !== undefined && (typeof overrides.contextStrategy !== "string" || !overrides.contextStrategy.trim() || overrides.contextStrategy.length > 2000)) throw Error("Invalid contextStrategy");
  if (overrides.completionStrategy !== undefined && (typeof overrides.completionStrategy !== "string" || !overrides.completionStrategy.trim() || overrides.completionStrategy.length > 2000)) throw Error("Invalid completionStrategy");
  if (overrides.nightlyStrategy !== undefined && (typeof overrides.nightlyStrategy !== "string" || !overrides.nightlyStrategy.trim() || overrides.nightlyStrategy.length > 2000)) throw Error("Invalid nightlyStrategy");
  modelRetryPolicy(overrides.modelRetry);
  contextPolicy(overrides.contextMaintenance);
  if (overrides.storage !== undefined && (!overrides.storage || typeof overrides.storage !== "object" || Array.isArray(overrides.storage) ||
      Object.keys(overrides.storage).some(key => key !== "engine" && key !== "activeLimitMiB" && key !== "hostJournal") ||
      (overrides.storage.engine !== undefined && (typeof overrides.storage.engine !== "string" || !overrides.storage.engine.trim() || overrides.storage.engine.length > 2000))))
    throw Error("storage.engine must be a non-empty engine name or connector module path");
  if (overrides.storage?.hostJournal !== undefined && (typeof overrides.storage.hostJournal !== "boolean" ||
      (overrides.storage.hostJournal && (!overrides.storage.engine || overrides.storage.engine === "partitioned-json"))))
    throw Error("storage.hostJournal must be boolean and requires a ledger connector when enabled");
  if (overrides.storage?.activeLimitMiB !== undefined && (!Number.isSafeInteger(overrides.storage.activeLimitMiB) || overrides.storage.activeLimitMiB < 0 || overrides.storage.activeLimitMiB > 1024))
    throw Error("storage.activeLimitMiB must be an integer 0..1024 (0 disables)");
  if (overrides.waits !== undefined && (!overrides.waits || typeof overrides.waits !== "object" || Array.isArray(overrides.waits) ||
      Object.keys(overrides.waits).some(key => key !== "maxShellSleepSeconds") ||
      (overrides.waits.maxShellSleepSeconds !== undefined && (!Number.isSafeInteger(overrides.waits.maxShellSleepSeconds) || overrides.waits.maxShellSleepSeconds < 0 || overrides.waits.maxShellSleepSeconds > 3600))))
    throw Error("waits.maxShellSleepSeconds must be an integer 0..3600 (0 disables)");
  if (overrides.updates !== undefined && (!overrides.updates || typeof overrides.updates !== "object" || Array.isArray(overrides.updates) ||
      Object.keys(overrides.updates).some(key => key !== "idleWaitSeconds") ||
      (overrides.updates.idleWaitSeconds !== undefined && !validIdleRestartWaitSeconds(overrides.updates.idleWaitSeconds))))
    throw Error("updates.idleWaitSeconds must be an integer from 0 to 3600");
  pruningPolicy(overrides.toolResultPruning);
  validateGatewayConfig(overrides.gateways);
  const activity = overrides.activity;
  if (activity !== undefined && (!activity || typeof activity !== "object" || Array.isArray(activity) ||
      (activity.enabled !== undefined && typeof activity.enabled !== "boolean") ||
      (activity.intervalMs !== undefined && (!Number.isFinite(activity.intervalMs) || activity.intervalMs < 1000 || activity.intervalMs > 300000)) ||
      (activity.maxAlive !== undefined && (!Number.isInteger(activity.maxAlive) || activity.maxAlive < 0 || activity.maxAlive > 120)))) {
    throw Error("Invalid activity policy");
  }
  const home = agentHome(overrides.home);
  return {
    activity: overrides.activity,
    agent: overrides.agent ?? (process.env.HAYATE_AGENT_AGENT?.trim() ? process.env.HAYATE_AGENT_AGENT : "agent"),
    home,
    cwd: overrides.cwd ?? process.cwd(),
    timezone: overrides.timezone ?? (process.env.TZ?.trim() ? process.env.TZ : systemTimezone()),
    model: overrides.model,
    thinking: overrides.thinking,
    localModelScheduling: overrides.localModelScheduling,
    reviewOverrides: { model: overrides.review?.model, thinking: overrides.review?.thinking },
    review: reviewConfig(overrides.review),
    reviewEngine: overrides.reviewEngine,
    contextStrategy: overrides.contextStrategy,
    completionStrategy: overrides.completionStrategy,
    nightlyStrategy: overrides.nightlyStrategy,
    plugins: overrides.plugins ?? [],
    workItems: overrides.workItems ?? true,
    configOverlays: overrides.configOverlays ?? {},
    reasoningEffortNoneModels: overrides.reasoningEffortNoneModels ?? [],
    reloadableToolPlugins: overrides.reloadableToolPlugins ?? [],
    autoReloadToolPlugins: overrides.autoReloadToolPlugins ?? false,
    reportProcessing: overrides.reportProcessing ?? "cron",
    wasmTools: overrides.wasmTools ?? [],
    protectedContent: overrides.protectedContent,
    skillUpdateSource: overrides.skillUpdateSource,
    completionCheck: overrides.completionCheck,
    // A legacy explicitChatJobs: false must not restore the retired chat-order workflow.
    taskLifecycle: { ...overrides.taskLifecycle, explicitChatJobs: true },
    modelRetry: overrides.modelRetry,
    typeSafeDecisions: overrides.typeSafeDecisions,
    modelRoles: overrides.modelRoles,
    hashtag: overrides.hashtag,
    dispatcher: dispatcherConfig(overrides.dispatcher),
    retainedWorkerRoles: overrides.retainedWorkerRoles,
    sessions: overrides.sessions ?? { provider: "native" },
    singleOperatorHistory: overrides.singleOperatorHistory,
    compaction: overrides.compaction ?? { strategy: "native" },
    contextMaintenance: contextPolicy(overrides.contextMaintenance),
    updates: overrides.updates,
    storage: overrides.storage,
    waits: overrides.waits,
    toolResultPruning: pruningPolicy(overrides.toolResultPruning),
    gateways: overrides.gateways ?? { progress: "off", statusReactions: false },
    tools: overrides.tools === undefined ? undefined : [...new Set(overrides.tools)],
    mcp: overrides.mcp ?? { enabled: false },
    persona: {
      soul: path.join(home, "SOUL.md"),
      voice: path.join(home, "VOICE.md"),
      personalitiesDir: path.join(home, "personalities"),
      ...overrides.persona,
      ...(overrides.persona?.overlays === undefined ? {} : {
        overlays: instructionPaths(overrides.persona.overlays).map(file => path.resolve(home, file)),
      }),
      ...(overrides.persona?.overlaysDir === undefined ? {} : {
        overlaysDir: path.resolve(home, instructionPaths([overrides.persona.overlaysDir])[0]!),
      }),
    },
    skills: { paths: [path.join(home, "skills")], context: "auto", adaptive: true, ...overrides.skills },
    language: { default: "en", ...overrides.language },
    cron: { jobsFile: path.join(home, "cron", "jobs.yaml"), ...overrides.cron },
    loop,
    lifecycle,
    rules: { soulPrecedence: overrides.rules?.soulPrecedence ?? "off" },
    softwareUpdates: softwareUpdatePolicy(overrides.softwareUpdates),
    memoryGuard: { percent: 90, ...overrides.memoryGuard },
    memory: memoryConfig(overrides.memory),
    admins: overrides.admins ?? [],
    approvers: overrides.approvers ?? [],
    home_address: overrides.home_address,
  };
}

function instructionPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(file => typeof file !== "string" || !file.trim())) {
    throw new Error("persona overlays must be nonempty file/directory paths");
  }
  return value;
}

/** Load canonical configuration, falling back to the pre-rename file on upgrade. */
export async function loadConfig(home?: string): Promise<HarnessConfig> {
  const base = defaultConfig(home ? { home } : {});
  const file = configurationFile(base.home);
  let raw: Partial<HarnessConfig> = {};
  try {
    raw = (parse(await readFile(file, "utf8")) ?? {}) as Partial<HarnessConfig>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return defaultConfig({ ...raw, home: base.home });
}
