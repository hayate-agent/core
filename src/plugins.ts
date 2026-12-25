import path from "node:path";
import { realpath } from "node:fs/promises";
import { missingModule, webModuleEntrypoint } from "./optional-web-module.js";
import { ValidatorRegistry, type ValidatorProvider } from "./validator.js";
import { MemoryOrchestrationRegistry, type MemoryOrchestrator } from "./memory-orchestration.js";
import { PolicyRegistry, type Policy } from "./policies.js";
import type { DispatcherStrategy } from "./dispatcher.js";
import type { MemoryProviderFactory } from "./memory.js";
import type { CompactionStrategy } from "./compaction.js";
import type { SessionProviderFactory } from "./sessions.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PluginToolResult } from "./plugin-tool-result.js";
export type { PluginToolResult, PluginToolTextPart, PluginToolImagePart } from "./plugin-tool-result.js";
import type { ActiveOperatorTurn, Address, Channel, Inbound, InputStatus, SendMeta, TurnEvent } from "./types.js";

export interface PluginTool {
  /** Must start with plugin_ to avoid overriding runtime tools. */
  name: string;
  description: string;
  parameters: { type: "object"; properties?: Record<string, unknown>; required?: string[]; [key: string]: unknown };
  /** A plain string stays the normal text result; `PluginToolResult` adds native image parts. */
  execute(input: Record<string, unknown>, context: { sessionKey: string; signal?: AbortSignal; cwd?: string; operatorTurn?: ActiveOperatorTurn;
    reportProgress?: (phase: string, state?: import("./types.js").CommandStatus["state"]) => void }): Promise<string | PluginToolResult>;
}

/** Plain text only: no terminal escape sequences or focus/input ownership. */
export interface PluginPanel {
  name: string;
  render(context: { agent: string }): string[];
}

import { validAssignment } from './task-lifecycle.js';
/** Remote transport input; routing/source fields are owned by the host. */
export interface PluginMessage {
  dispatchDialog?: import('./dispatch-dialog.js').DialogBinding;
  routing?: import('./dashboard-routing.js').RoutingOverrides;
  assignment?: Omit<import('./task-lifecycle.js').AssignmentBinding,'input'>;
  session: string;
  target: string;
  text: string;
  sender?: string;
  id?: string;
  thread?: string;
  /** Opaque attachment references; the host still validates session scope and bytes. */
  attachments?: import('./types.js').InboundAttachment[];
  /** Explicit delivery intent, independent of turn settings and busy defaults. */
  deliveryMode?: "steer" | "followUp" | "idle";
  /** Trusted adapter-supplied original send time (epoch ms) of the operator message. */
  sentAt?: number;
  /** Trusted adapter-selected overrides; routing/authority remain host-owned. */
  turn?: import("./types.js").TurnOptions;
}

export interface PluginChannel {
  commandStatus?(to: Address, status: import("./types.js").CommandStatus): void;
  readonly name: string;
  /** See Channel.operatorSender: declare only for an authenticated operator surface. */
  readonly operatorSender?: string;
  readonly messaging?: import("./types.js").ChannelMessaging;
  readonly conversationPolicy?: 1;
  /** `session` is this channel's own session id (as in PluginMessage.session): true while the operator deleted it. */
  conversationRetired?(session: string): boolean;
  /** Every input is a literal turn (never a command): external programmatic clients, not the operator. */
  readonly literalInput?: true;
  /** Per-message literal decision by the trusted channel; `true` = this message is a literal turn (never a command/operator). Ignored when `literalInput` is fixed. */
  literalInputFor?(message: { session: string; target: string; text: string; sender?: string; thread?: string }): boolean;
  /** Implements SendMeta.progressId resolution, ordered edits and final replacement. */
  readonly editableProgress?: boolean;
  progressEnabled?(): boolean;
  configureGateway?(settings: import("./gateway-settings.js").GatewaySettings): void;
  turnStatus?(to: Address, input: Inbound, status: "started" | "completed" | "failed" | "cancelled"): Promise<void>;
  /** Stable adapter-side ID (same namespace as PluginMessage.id). */
  inputStatus?(to: Address, inputId: string, status: InputStatus): Promise<void>;
  /** `control.cancel` stops one of THIS channel's own inputs (same session/id namespace as PluginMessage). */
  start(deliver: (message: PluginMessage) => Promise<void>, control?: PluginChannelControl): Promise<void>;
  send(to: Address, text: string, meta?: SendMeta): Promise<void>;
  stop(budgetMs?: number): Promise<void>;
  turnEvent?(to: Address, event: TurnEvent, input?: Inbound): void;
  taskActivity?(to: Address, event: import("./activity.js").ActivityEvent, input: Inbound): void;
  /** Private, owner-scoped detail path, never part of broadcast activity. */
  workerToolDetail?(to: Address, runId:string, event:Extract<TurnEvent,{type:'tool'}>, sessionKey:string):void;
  typing?(to: Address, on: boolean): Promise<void>;
}

import {validDialog} from './dispatch-dialog.js';
export interface PluginChannelControl {
  readonly finalReplies?: 1;
  /** This host applies the MCP OAuth tool guard to per-conversation sessions. */
  readonly mcpConversationSessions?: 1;
  cancel(session: string, id: string): Promise<"queued" | "running" | false>;
}

/** Constrain untrusted transport metadata, even though the plugin code itself is trusted. */
function wrapChannel(channel: PluginChannel): Channel {
  const name = channel.name;
  return {
    name,
    start: (deliver, _dedup, control) => channel.start(async (message) => {
      if (!message || typeof message.session !== "string" || !message.session ||
          typeof message.target !== "string" || !message.target || typeof message.text !== "string" ||
          [message.sender, message.id, message.thread].some((v) => v !== undefined && typeof v !== "string")) {
        throw new Error(`Invalid message from plugin channel ${name}`);
      }
      if (message.deliveryMode !== undefined && !["steer", "followUp", "idle"].includes(message.deliveryMode)) {
        throw new Error(`Invalid delivery mode from plugin channel ${name}`);
      }
      if (message.turn !== undefined && (!message.turn || typeof message.turn !== "object" || Array.isArray(message.turn) ||
          Object.entries(message.turn).some(([key, value]) => !["model", "thinking", "instructions"].includes(key) || typeof value !== "string"))) {
        throw new Error(`Invalid turn settings from plugin channel ${name}`);
      }
      const input: Inbound = {
        source: "channel", text: message.text, turn: message.turn ? structuredClone(message.turn) : undefined,
        sessionKey: `plugin:${name}:${message.session}`,
        ...(message.attachments !== undefined ? { attachments: structuredClone(message.attachments) } : {}),
        ...(message.deliveryMode !== undefined ? { deliveryMode: message.deliveryMode } : {}),
        sender: message.sender,
        id: message.id === undefined ? undefined : `plugin:${name}:${message.id}`,
        replyTo: { channel: name, target: message.target, thread: message.thread },
        ...(typeof message.sentAt === "number" && Number.isSafeInteger(message.sentAt) && message.sentAt > 0 ? { sentAt: message.sentAt } : {}),
      };
      if (message.dispatchDialog !== undefined) {
        if(name!=='workspaces'||message.session!==message.target||message.sender!=='operator'||message.assignment||message.deliveryMode!=='idle'||!validDialog(message.dispatchDialog))throw Error('Invalid dispatch dialogue');
        input.dispatchDialog=structuredClone(message.dispatchDialog);
      }
      if (message.routing !== undefined) {
        if (name !== 'workspaces' || message.sender !== 'operator' || message.session !== message.target) throw Error('Invalid routing ingress');
        input.routing = routingOverrides(message.routing);
      }
      if (message.assignment !== undefined) {
        if (name !== 'workspaces' || message.sender !== 'operator' || message.target !== message.session || !input.id ||
            !input.id.startsWith(input.sessionKey+':')) throw Error('Invalid assignment ingress');
        const {event,task,requirement,expiresAt} = message.assignment;
        input.assignment = {event,task,input:input.id,...(requirement ? {requirement:structuredClone(requirement)} : {}),...(expiresAt !== undefined ? {expiresAt} : {})};
        if (!validAssignment(input.assignment)) throw Error('Invalid assignment binding');
      }
      await deliver(input);
    }, control ? Object.freeze({
      ...(control.finalReplies === 1 ? { finalReplies: 1 as const } : {}),
      ...(name === "mcp" ? { mcpConversationSessions: 1 as const } : {}),
      // Namespaced exactly like delivered inputs: a channel can only address its own sessions and ids.
      cancel: (session: string, id: string) => {
        if (typeof session !== "string" || !session || typeof id !== "string" || !id) return Promise.reject(new Error("Invalid cancel target"));
        return control.cancel(`plugin:${name}:${session}`, `plugin:${name}:${id}`);
      },
    }) : undefined),
    ...(channel.literalInput === true ? { literalInput: true as const } : {}),
    ...(typeof channel.literalInputFor === "function" ? { literalInputFor: (input: Inbound) => {
      const prefix = `plugin:${name}:`;
      return channel.literalInputFor!({
        session: input.sessionKey?.startsWith(prefix) ? input.sessionKey.slice(prefix.length) : "",
        target: input.replyTo?.target ?? "", text: input.text, sender: input.sender, thread: input.replyTo?.thread,
      }) === true;
    } } : {}),
    ...(channel.messaging ? { messaging: channel.messaging } : {}),
    ...(typeof channel.operatorSender === "string" && channel.operatorSender ? { operatorSender: channel.operatorSender } : {}),
    ...(channel.conversationPolicy === 1 ? { conversationPolicy: 1 as const } : {}),
    ...(typeof channel.conversationRetired === "function" ? { conversationRetired: (sessionKey: string) => {
      const prefix = `plugin:${name}:`;
      return sessionKey.startsWith(prefix) && sessionKey.length > prefix.length && channel.conversationRetired!(sessionKey.slice(prefix.length)) === true;
    } } : {}),
    editableProgress: channel.editableProgress === true,
    ...(channel.progressEnabled ? { progressEnabled: () => channel.progressEnabled!() } : {}),
    send: (to, text, meta) => channel.send(to, text, meta),
    stop: (budget) => channel.stop(budget),
    ...(channel.configureGateway ? { configureGateway: (settings: import("./gateway-settings.js").GatewaySettings) => channel.configureGateway!(settings) } : {}),
    ...(channel.commandStatus ? { commandStatus: (to: Address, status: import("./types.js").CommandStatus) => channel.commandStatus!(to, status) } : {}),
    ...(channel.turnStatus ? { turnStatus: (to: Address, input: Inbound, status: "started" | "completed" | "failed" | "cancelled") => channel.turnStatus!(to, input, status) } : {}),
    ...(channel.inputStatus ? { inputStatus: async (to: Address, inputId: string, status: InputStatus) => {
      const prefix = `plugin:${name}:`;
      if (inputId.startsWith(prefix)) await channel.inputStatus!(to, inputId.slice(prefix.length), status);
    } } : {}),
    ...(channel.turnEvent ? { turnEvent: (to: Address, event: TurnEvent, input?: Inbound) => channel.turnEvent!(to, event, input) } : {}),
    ...(name==='workspaces' && channel.workerToolDetail ? {workerToolDetail: (to:Address,id:string,event:Extract<TurnEvent,{type:'tool'}>,key:string)=>channel.workerToolDetail!(to,id,event,key)} : {}),
    ...(channel.taskActivity ? { taskActivity: (to: Address, event: import("./activity.js").ActivityEvent, input: Inbound) => channel.taskActivity!(to, event, input) } : {}),
    ...(channel.typing ? { typing: (to: Address, on: boolean) => channel.typing!(to, on) } : {}),
  };
}

export interface PluginWidget {
  /** Synchronous terminal component, rendered inside the bounded dialog area. */
  render(width: number): string[];
  handleInput(data: string): { value: string } | { cancel: true } | void;
  invalidate?(): void;
}

export interface PluginUI {
  prompt(message: string, secret?: boolean): Promise<string>;
  select(message: string, choices: Array<{ id: string; label: string }>): Promise<string>;
  confirm(message: string): Promise<boolean>;
  custom(message: string, widget: PluginWidget): Promise<string>;
  notify(message: string): void;
}

export interface PluginCommand {
  name: string;
  help: string;
  /** Default true. Explicit false permits ordinary channel users. */
  admin?: boolean;
  run(args: string, context: { sessionKey: string; sender?: string; inputId?: string; source?: Inbound["source"]; operatorAuthorized?: boolean; ui?: PluginUI; cwd?: string; operatorSeq?: number;
    /** Input from a multi-chat operator surface (WebUI/workspace, host-stamped): chat-scoped views apply. */
    reportProgress?: (phase: string, state?: import("./types.js").CommandStatus["state"]) => void;
    chatSurface?: boolean }): Promise<string | void>;
}

import { ReportProcessingRegistry, type ReportProcessing } from "./report-processing.js";

export interface HostExecutionContexts {
  get(sessionKey: string): { cwd: string; directories: string[] };
  bind(sessionKey: string, context: { cwd: string; directories?: string[] }): Promise<{ cwd: string; directories: string[] }>;
  /** Explicit operator folder change of an existing, idle conversation. Refused while work runs or is
   * queued; the stored conversation continues in the new folder. Optional for older hosts. */
  change?(sessionKey: string, context: { cwd: string; directories?: string[] }): Promise<{ cwd: string; directories: string[] }>;
}
/** One order of a conversation as a work view shows it: id, status and the planned steps (todos). Bounded; display only. */
export interface OrderView {
  id: string; status: "open" | "done" | "unresolved"; original: string; at: number;
  /** Open orders only: current runtime state (e.g. "läuft", "gestoppt", "angehalten (Rückfrage offen)") and the operator
   * commands that apply (`/orders start|stop <id>`, sent by the operator through the chat; the view itself grants nothing). */
  runtime?: string; actions?: Array<"start" | "stop">;
  backgroundJob?: true;
  jobState?: "scheduled" | "paused" | "queued" | "running" | "waiting" | "finished" | "stopped" | "held" | "ended";
  questions?: Array<{ id: string; text: string }>;
  /** Retained unresolved main-turn calls; display only, never arguments or results. */
  unresolvedActions?: Array<{ turnId: string; id: string; name: string; state: "pending" | "unknown" }>;
  steps: Array<{ id: string; title: string; status: "open" | "running" | "waiting" | "done" | "omitted" }>;
}
export interface HostOrders { list(sessionKey: string): OrderView[]; backgroundJobs?: true;
  assignmentVersion?: 2;
  answerReceipt?(sessionKey: string, messageId: string): import('./execution.js').Execution['status'] | undefined;
  reviewRequirement?(sessionKey:string): {requirement:NonNullable<import('./task-lifecycle.js').AssignmentBinding['requirement']>; report(value:import('./assignment-state.js').Capability):Promise<void>} | undefined;
  assignmentState?(sessionKey:string, messageId:string, version?:1|2): ReturnType<typeof import('./assignment-state.js').assignmentState>;
  dispatchViews?(sessionKey: string, ids: readonly string[]): Record<string, import('./dispatch-view.js').DispatchView>;
  dispatchInteraction?(key:string,id:string,ref:string,text:string,mode:string,history?:import('./dispatch-dialog.js').DialogTurn[]):Promise<{kind:string;discuss:boolean;title:string;question:string;instructions:string}>;
  reviewDispatchDiscussion?(key:string,id:string,ref:string,text:string):Promise<boolean>;
  pendingDispatchQuestions?(key:string):Array<{id:string;ref:string;title:string;text:string;revision?:string}>;
  answerDispatch?(key:string,id:string,ref:string,text:string):Promise<{state:'pending'|'applied'}>;
  /** Includes delegated chat turns intentionally absent from the job list. */
  workerQuestions?(sessionKey: string): Array<{ jobId: string; questionId: string }>;
}
/** The scheduled jobs (cron) that wake the agent up, as seen from ONE conversation: its own jobs and the agent-wide ones. Read-only; pausing,
 * resuming and running stay with the operator command (`/cron`). */
export interface HostCron { list(sessionKey: string): import("./scheduler.js").CronView[] }
/** One model the operator may pick for a chat: its `provider/model` ref and the reasoning levels it supports ("off" only = no reasoning). */
export interface ModelChoice { ref: string; reasoning: string[] }
/** The models this agent can use, read-only (for a model picker). Choosing one stays with the operator command (`/model`, `/reasoning`). */
export interface HostModels { list(): Promise<ModelChoice[]>; defaults?(cwd?: string): { model?: string; thinking?: string } | Promise<{ model?: string; thinking?: string }>; selection?(): { model?: string; thinking?: string } }
export interface PluginService { version: number; implementation: unknown }
export interface PluginServices { get(name: string): PluginService | undefined }

/** Version 1: the maximum wait for an idle moment before an automatic update restart. */
import { routingOverrides } from './dashboard-routing.js';
export interface HostAgentSettings {
  routing?(): unknown;
  readonly version: 1;
  get(): { updateIdleWaitSeconds: number; source: string; min: number; max: number; restartPending: boolean };
  /** undefined restores the installation default. Rejects values outside min..max. */
  setUpdateIdleWaitSeconds(seconds: number | undefined): Promise<void>;
}

export interface PluginAPI {
  readonly version: 1;
  readonly channelAttachments?: 1;
  readonly channelDeliveryModes?: 1;
  readonly channelInputStatus?: 1;
  /** Final reply delivery includes its exact originating inbound id when exclusive. */
  readonly channelFinalReplyIdentity?: 1;
  /** Host enforces MCP identity tool limits at the actual tool boundary. */
  readonly externalMcpToolGuard?: 1;
  /** Trusted in-process capabilities; never infer authority from model input. */
  readonly executionContexts?: HostExecutionContexts;
  /** Reserve host admission for trusted work outside model turns. */
  readonly foregroundWork?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Tools of the operator's enabled MCP servers for generated dashboards; reads are only those the server marks readOnly. */
  readonly mcpTools?: import("./mcp-management.js").DashboardToolHost;
  readonly mcpOAuth?: ReturnType<import("./mcp-management.js").McpManagement["webHost"]>;
  /** The operator's orders of ONE conversation, read-only (for a work view). Changing an order stays with the operator command. */
  readonly orders?: HostOrders;
  /** The scheduled jobs of ONE conversation (plus agent-wide ones), read-only (for a work view). */
  readonly cron?: HostCron;
  /** Operator agent settings exposed to trusted UI gateways (e.g. the WebUI). The gateway
   * authorizes the operator; the host validates every value. */
  readonly agentSettings?: HostAgentSettings;
  readonly runtimeVersions?: Pick<ReturnType<typeof import("./runtime-versions.js").createRuntimeVersions>, "version" | "read">;
  /** The usable models with their reasoning levels, read-only (for a model picker in the chat header). */
  readonly models?: HostModels;
  /** Read the slash catalog as the sender of a registered channel, without submitting input. */
  readonly slashCommands?: (channel: string, sender: string, sessionKey: string) => Promise<{ name: string; description?: string; kind?: "skill" }[]>;
  /** Effective plugin configuration file in home (installation file plus operator-released agent overlay keys). */
  readonly config?: import("./config-overlays.js").HostConfig;
  readonly services: PluginServices;
  registerService(name: string, version: number, implementation: object): void;
  readonly agent: string;
  readonly home: string;
  readonly cwd: string;
  registerCommand(command: PluginCommand): void;
  registerChannel(channel: PluginChannel): void;
  registerTool(tool: PluginTool): void;
  registerSessionProvider(name: string, factory: SessionProviderFactory): void;
  registerValidatorProvider(provider: ValidatorProvider): void;
  /** Separate advisory consumer; validator registration never selects Dispatcher. */
  registerDispatchDecisionProvider(provider: ValidatorProvider): void;
  registerMemoryProvider(name: string, factory: MemoryProviderFactory): void;
  registerMemoryOrchestrator(name: string, implementation: MemoryOrchestrator): void;
  registerReportProcessing(name: string, implementation: ReportProcessing): void;
  registerCompaction(name: string, strategy: CompactionStrategy): void;
  registerPanel(panel: PluginPanel): void;
  /** Register execution policy; activation is selected explicitly by host configuration. */
  registerDispatcher(strategy: DispatcherStrategy): void;
  /** Trusted optional hooks; ordered by registration, no implicit default veto. */
  registerPolicy(policy: Policy): () => void;
  /** Cleanup runs in reverse registration order, including failed initialization. */
  onStop(cleanup: () => Promise<void> | void): void;
}

export interface PluginModule {
  apiVersion: 1;
  /** Foreground work uses host ingress/tools; remaining resources use onStop cleanup. */
  updateAdmission?: "foreground-owned";
  activate(api: PluginAPI): Promise<void> | void;
}

/** Trusted, explicitly configured local ESM modules. This is not a code sandbox. */
export class PluginHost {
  private readonly activatedFiles = new Set<string>();
  get activePluginFiles(): readonly string[] { return [...this.activatedFiles]; }
  private readonly unsupportedUpdateOwners = new Set<string>();
  updateBlockers(): string[] { return [...this.unsupportedUpdateOwners].map(owner => `unsupported update owner: ${owner}`); }
  readonly policies: PolicyRegistry;
  constructor(requiredPolicies: readonly string[] = []) { this.policies = new PolicyRegistry(requiredPolicies); }
  private readonly serviceEntries = new Map<string, PluginService>();
  readonly services: PluginServices = Object.freeze({ get: (name: string) => this.serviceEntries.get(name) });
  readonly commands = new Map<string, PluginCommand>();
  readonly channels = new Map<string, Channel>();
  readonly tools = new Map<string, PluginTool>();
  readonly compactions = new Map<string, CompactionStrategy>();
  readonly validators = new ValidatorRegistry();
  readonly dispatchDecisions = new ValidatorRegistry();
  readonly memoryOrchestration = new MemoryOrchestrationRegistry();
  readonly reportProcessing = new ReportProcessingRegistry();
  readonly memoryProviders = new Map<string, MemoryProviderFactory>();
  readonly sessionProviders = new Map<string, SessionProviderFactory>();
  readonly panels = new Map<string, PluginPanel>();
  readonly dispatchers = new Map<string, DispatcherStrategy>();
  private cleanups: Array<() => Promise<void> | void> = [];
  private closed = false;
  private closing = false;
  private loading?: Promise<void>;
  private stopping?: Promise<void>;

  load(files: string[], context: Pick<PluginAPI, "agent" | "home" | "cwd"> & Pick<Partial<PluginAPI>, "executionContexts" | "foregroundWork" | "mcpTools" | "mcpOAuth" | "agentSettings" | "runtimeVersions" | "orders" | "models" | "slashCommands" | "cron" | "config" | "externalMcpToolGuard">, reserved: Iterable<string>, reservedChannels: Iterable<string> = ["console", "api", "matrix"], bundled: PluginModule[] = [], optionalModules: Iterable<string> = []): Promise<void> {
    if (this.closed || this.closing) return Promise.reject(new Error("Plugin host is closed"));
    if (this.loading) return Promise.reject(new Error("Plugin activation already in progress"));
    const loading = this.activate(files, context, reserved, reservedChannels, bundled, optionalModules);
    this.loading = loading;
    void loading.finally(() => { if (this.loading === loading) this.loading = undefined; }).catch(() => {});
    return loading;
  }

  private async activate(files: string[], context: Pick<PluginAPI, "agent" | "home" | "cwd"> & Pick<Partial<PluginAPI>, "executionContexts" | "foregroundWork" | "mcpTools" | "mcpOAuth" | "agentSettings" | "runtimeVersions" | "orders" | "models" | "slashCommands" | "cron" | "config" | "externalMcpToolGuard">, reserved: Iterable<string>, reservedChannels: Iterable<string> = ["console", "api", "matrix"], bundled: PluginModule[] = [], optionalModules: Iterable<string> = []): Promise<void> {
    if (this.closed) throw new Error("Plugin host is closed");
    const names = new Set([...reserved, ...this.commands.keys()]);
    const channelNames = new Set([...reservedChannels, ...this.channels.keys()]);
    const optional = new Set([...optionalModules].map(file => file.startsWith("file:") ? fileURLToPath(file) : path.resolve(context.home, file)));
    try {
      for (const source of [...bundled, ...files]) {
        const location = typeof source === "string" ? path.resolve(context.home, source) : "bundled core plugin";
        if (typeof source === "string" && (optional.has(location) || webModuleEntrypoint(location)) && await missingModule(location)) {
          console.error("[plugins] Optional Web plugin is not installed; continuing without it");
          continue;
        }
        let pinned: URL | undefined;
        let module: PluginModule;
        if (typeof source === "string") {
          pinned = await realpath(location).then(pathToFileURL).catch(error => {
            if (error.code !== "ENOENT") throw error;
            return pathToFileURL(location); // Keep Node's diagnostic for required entries.
          });
          module = (await import(pinned.href)).default as PluginModule;
        } else module = source;
        if (!module || module.apiVersion !== 1 || typeof module.activate !== "function") throw new Error(`Invalid plugin API: ${location}`);
        if (typeof source === "string" && module.updateAdmission !== "foreground-owned") this.unsupportedUpdateOwners.add(`plugin ${this.unsupportedUpdateOwners.size + 1}`);
        let registering = true;
        try {
          await module.activate(Object.freeze({
            version: 1 as const, channelAttachments: 1 as const, channelDeliveryModes: 1 as const, channelInputStatus: 1 as const, channelFinalReplyIdentity: 1 as const, ...context,
            services: this.services,
            registerService: (name: string, version: number, implementation: object) => {
              if (!registering || !/^[a-z][a-z0-9_-]*$/.test(name) || !Number.isSafeInteger(version) || version < 1 ||
                  !implementation || typeof implementation !== "object" || Array.isArray(implementation)) throw Error("Invalid plugin service");
              if (this.serviceEntries.has(name)) throw Error(`Plugin service conflict: ${name}`);
              this.serviceEntries.set(name, Object.freeze({ version, implementation }));
            },
            registerCommand: (command: PluginCommand) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (!command || typeof command.name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(command.name) || typeof command.help !== "string" || typeof command.run !== "function" ||
                  (command.admin !== undefined && typeof command.admin !== "boolean")) throw new Error("Invalid plugin command");
              if (names.has(command.name)) throw new Error(`Command conflict: /${command.name}`);
              names.add(command.name);
              this.commands.set(command.name, Object.freeze({ ...command, admin: command.admin ?? true, run: command.run.bind(command) }));
            },
            registerPolicy: (policy: Policy) => {
              if (!registering) throw new Error("Plugin registration is closed");
              return this.policies.register(policy);
            },
            registerDispatcher: (strategy: DispatcherStrategy) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (!strategy || typeof strategy.name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(strategy.name) ||
                  !Number.isSafeInteger(strategy.version) || strategy.version < 1 || typeof strategy.replaySafe !== "boolean" ||
                  typeof strategy.execute !== "function" || (strategy.decisionBoundary !== undefined && typeof strategy.decisionBoundary !== "function")) throw new Error("Invalid dispatcher strategy");
              if (strategy.name === "direct" || strategy.name === "sequential" || this.dispatchers.has(strategy.name)) throw new Error(`Dispatcher conflict: ${strategy.name}`);
              this.dispatchers.set(strategy.name, Object.freeze({
                name: strategy.name, version: strategy.version, replaySafe: strategy.replaySafe,
                execute: strategy.execute.bind(strategy),
                ...(strategy.decisionBoundary ? { decisionBoundary: strategy.decisionBoundary.bind(strategy) } : {}),
              }));
            },
            registerCompaction: (name: string, strategy: CompactionStrategy) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (typeof name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(name) || typeof strategy?.compact !== "function") throw new Error("Invalid compaction strategy");
              if (name === "native" || this.compactions.has(name)) throw new Error(`Compaction conflict: ${name}`);
              this.compactions.set(name, Object.freeze({ compact: strategy.compact.bind(strategy) }));
            },
            registerReportProcessing: (name: string, implementation: ReportProcessing) => {
              if (!registering) throw Error("Plugin registration is closed");
              this.reportProcessing.register(name, implementation);
            },
            registerMemoryOrchestrator: (name: string, implementation: MemoryOrchestrator) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (["default", "none"].includes(name)) throw new Error("Reserved memory orchestrator");
              this.memoryOrchestration.register(name, implementation);
            },
            registerValidatorProvider: (provider: ValidatorProvider) => {
              if (!registering) throw Error("Validator registration closed");
              this.validators.register(provider);
            },
            registerDispatchDecisionProvider: (provider: ValidatorProvider) => {
              if (!registering) throw Error("Dispatcher decision registration closed");
              this.dispatchDecisions.register(provider);
            },
            registerMemoryProvider: (name: string, factory: MemoryProviderFactory) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (!/^[a-z][a-z0-9_-]*$/.test(name) || name === "local" || typeof factory !== "function" || this.memoryProviders.has(name)) throw new Error("Invalid or duplicate memory provider");
              this.memoryProviders.set(name, factory);
            },
            registerSessionProvider: (name: string, factory: SessionProviderFactory) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (typeof name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(name) || typeof factory !== "function") throw new Error("Invalid session provider");
              if (name === "native" || name === "filesystem" || this.sessionProviders.has(name)) throw new Error(`Session provider conflict: ${name}`);
              this.sessionProviders.set(name, factory);
            },
            registerTool: (tool: PluginTool) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (!tool || typeof tool.name !== "string" || !/^plugin_[a-z][a-z0-9_]*$/.test(tool.name) ||
                  typeof tool.description !== "string" || !tool.description.trim() || typeof tool.execute !== "function" ||
                  !tool.parameters || tool.parameters.type !== "object" || Array.isArray(tool.parameters)) throw new Error("Invalid plugin tool");
              if (this.tools.has(tool.name)) throw new Error(`Tool conflict: ${tool.name}`);
              this.tools.set(tool.name, Object.freeze({ ...tool, parameters: structuredClone(tool.parameters), execute: tool.execute.bind(tool) }));
            },
            registerPanel: (panel: PluginPanel) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (!panel || typeof panel.name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(panel.name) || typeof panel.render !== "function") throw new Error("Invalid plugin panel");
              if (this.panels.has(panel.name)) throw new Error(`Panel conflict: ${panel.name}`);
              this.panels.set(panel.name, Object.freeze({ ...panel, render: panel.render.bind(panel) }));
            },
            registerChannel: (channel: PluginChannel) => {
              if (!registering) throw new Error("Plugin registration is closed");
              if (!channel || typeof channel.name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(channel.name) ||
                  [channel.start, channel.send, channel.stop].some((fn) => typeof fn !== "function") ||
                  [channel.turnEvent, channel.turnStatus, channel.inputStatus, channel.taskActivity, channel.typing, channel.conversationRetired].some((fn) => fn !== undefined && typeof fn !== "function")) throw new Error("Invalid plugin channel");
              if (channelNames.has(channel.name)) throw new Error(`Channel conflict: ${channel.name}`);
              channelNames.add(channel.name);
              this.channels.set(channel.name, wrapChannel(channel));
            },
            onStop: (cleanup: () => Promise<void> | void) => {
              if (!registering || typeof cleanup !== "function") throw new Error("Invalid cleanup registration");
              this.cleanups.push(cleanup);
            },
          }));
          if (pinned) this.activatedFiles.add(fileURLToPath(pinned));
        } finally { registering = false; }
      }
      this.policies.assertReady();
    } catch (err) {
      await this.dispose().catch(() => {});
      this.reportProcessing.clear();
      this.serviceEntries.clear();
      this.commands.clear();
      this.channels.clear();
      this.tools.clear();
      this.memoryProviders.clear();
      this.sessionProviders.clear();
      this.compactions.clear();
      this.panels.clear();
      this.dispatchers.clear();
      throw err;
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closing = true;
    this.stopping = (async () => {
      // An async activation owns its resources until it settles. Never acknowledge
      // shutdown while it can still register new resources after cleanup.
      await this.loading?.catch(() => {});
      await this.dispose();
    })();
    return this.stopping;
  }

  private async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.activatedFiles.clear();
    this.policies.clear();
    this.serviceEntries.clear();
    this.memoryOrchestration.clear();
    this.commands.clear();
    this.channels.clear();
    this.tools.clear();
    this.memoryProviders.clear();
    this.sessionProviders.clear();
    this.compactions.clear();
    this.panels.clear();
    this.dispatchers.clear();
    const errors: unknown[] = [];
    try { await this.reportProcessing.stop(); } catch (error) { errors.push(error); }
    this.reportProcessing.clear();
    for (const cleanup of this.cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch (err) { errors.push(err); }
    }
    if (errors.length) throw new AggregateError(errors, "Plugin cleanup failed");
  }
}
