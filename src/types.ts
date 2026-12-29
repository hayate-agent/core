/**
 * Core contracts. Nothing in here knows about PI: the runtime is swappable.
 */

/** Where an input came from. */
export type InputSource = "channel" | "cron" | "api" | "heartbeat" | "loop" | "goal" | "host";

/** Where a reply goes. `channel` + `target` identify a conversation (e.g. matrix + room id). */
export interface Address {
  channel: string;
  target: string;
  thread?: string;
}

export interface InboundAttachment { sessionKey: string; sha256: string; size: number; name: string }
export interface PromptImage { type: "image"; data: string; mimeType: string }

export interface Inbound {
  dispatchDialog?: import('./dispatch-dialog.js').DialogBinding;
  routing?: import('./dashboard-routing.js').RoutingOverrides;
  /** Host/job output-language preference, not executable instructions or authority. */
  language?: string;
  /** Content-addressed blobs under the configured attachment root; never inline binary state. */
  attachments?: InboundAttachment[];
  /** Explicit channel delivery selection; absent means the configured busy default. */
  deliveryMode?: "steer" | "followUp" | "idle";
  /** Native follow-up may already have taken effect; never replay without reconciliation. */
  nativeFollowUpAttempted?: boolean;
  /** Channel-level id (e.g. Matrix event id) to drop duplicates on redelivery. */
  id?: string;
  /** Several channel messages merged into one turn; seen parts are dropped on redelivery. */
  parts?: Array<{ id: string; text: string }>;
  /** Stable conversation key; one runtime session per key. */
  sessionKey: string;
  text: string;
  source: InputSource;
  /** Set only by authenticated external API ingress, not synthetic API work. */
  operatorIngress?: true;
  /** Host-stamped at channel ingress: the receiving adapter declared this sender as its authenticated
   * operator (`Channel.operatorSender`). Any adapter-supplied value is stripped first. */
  operatorSurface?: true;
  /** Host-stamped at ingress of a literal-input channel: the text is a turn, never a command. */
  literal?: true;
  /** Explicitly admitted loop occurrence, durably retained independently of timer ticks. */
  explicitLoopRun?: boolean;
  /** Trusted command expansion: this input owns a durable background job. */
  explicitBackgroundJob?: true;
  /** Host event identity for authority checks; event data never grants continuation. */
  hostEvent?: { executionId: string; nativeSubagent?: true; question?: { id: string; eventId: string }; assessmentStalled?: { eventId: string } };
  /** Host scheduler fingerprint; model text cannot establish source scope. */
  cronScope?: string;
  /** Stable configured definition, independent of the current prompt-file contents. */
  cronDefinition?: string;
  /** Host recurring source/configuration identity; not inferred from equal prompt text.
   * Explicit operator/API occurrences deliberately omit it. */
  recurringSource?: string;
  /** Trusted scheduler metadata; output never expands the configured follow-up scope. */
  cronReport?: { job: string; runId: string; createdAt: number; audience: "agent" | "user";
    original: string; authorization?: string; maxTasks: number; output?: string; completedOutput?: string };
  /** Stable core ledger identity, independent of transport IDs and runtime sessions. */
  executionTurnId?: string;
  /** Host-persisted acceptance basis, never reconstructed from worker replies. */
  doneContract?: import("./done-contract.js").DoneContract;
  /** Durable, bounded continuation plan supplied during this turn. */
  continuation?: { /** Optional existing task in this session; never grants new authority. */
    taskId?: string;
    state: "continue" | "waiting" | "blocked" | "completed"; holdCause?: import('./worker-continuity.js').HoldCause; next?: string; expiresAt?: number;
    /** Independent validator suggestion; adopted only by the originating durable turn settlement. */
    taskPlan?: { basisEventId: string; todos: import("./task-lifecycle.js").TaskTodo[] };
    /** Advisory preparation; host executes existing maintenance before authorized work. */
    contextPreparation?: "compact" | "handover";
    /** Independent assessor's stable substantive milestone, not working-model authority. */
    progress?: { fingerprint: string; advanced: boolean };
    /** Independent evidence-bound justification for useful work despite repeated observations.
     * Never copied from the working model's checkpoint. Not itself progress credit. */
    announcedOnly?: true;
    repetitionReview?: { evidence: string; reason: string };
    acceptance?: import("./done-contract.js").AcceptanceGap;
    /** Positive designation of the ENTIRE reply, not just the wait. Absent means ordinary chat.
     * The pinned continuation tool does not yet expose this core contract. */
    replyKind?: "routine" | "substantive";
    wait?: { reason: string; retryAfterMs: number; deadline: number } };
  /** Trusted timer checkpoint, captured before claiming a persisted wait. */
  waitRecheck?: { reason: string; next: string };
  /** Durable prerequisite on a checker-authorized queued continuation. */
  contextPreparation?: "compact" | "handover";
  /** Host-bound operation receipt; delivery/restart must not repeat successful preparation. */
  contextPreparationOperationId?: string;
  continuationDepth?: number;
  /** Host-issued recheck provenance; productive tools must acquire a work step first. */
  waitCheck?: { sequence: number; productive?: boolean };
  /** Host-assigned durable task identity, never a model authorization grant. */
  taskId?: string;
  /** Core operator authority captured at admission, not reconstructed from model text. */
  assignment?: import('./task-lifecycle.js').AssignmentBinding;
  taskRef?: import("./task-lifecycle.js").TaskRef;
  taskRevision?: number;
  /** Withdrawn before its prompt (newer operator input): never executed; only its empty turn settlement remains. */
  withdrawn?: true;
  /** Durable operator ingress sequence reserved at acceptance (persisted with the inbox). */
  operatorSeq?: number;
  /** Channel-supplied original send time of this operator message (e.g. Matrix origin_server_ts).
   * Unlike host receipt it survives replay/backfill; absent means unknown (never host time). */
  sentAt?: number;
  /** Trusted numeric authorization boundary inherited by generated work. */
  continuationExpiresAt?: number;
  /** Core-captured original chat input; inherited by generated follow-ups, never reply text. */
  completionAnchor?: { id: string; task: string; receivedAt: number; /** Exact channel inputs to acknowledge if this order is independently closed. */ inputIds?: string[]; /** Channel-supplied original send time of the operator message (validated Inbound.sentAt). Fallback/synthetic anchors never carry it. */ operatorSentAt?: number; language?: string; languageContext?: "conversation" | "background"; replyTo?: Address; outputTags?: string[]; hashtagSelection?: import("./hashtags.js").HashtagSelection };
  /** Host-captured assignment labels, persisted with the inbox; never model authority. */
  outputTags?: string[];
  /** Durable semantic metadata retry; the existing inbox tick resumes it after restart. */
  topicPending?: { attempts: number; nextAt: number; inFlight?: boolean };
  /** Host-owned bounded evidence for independent completion assessment; never an authority grant. */
  completionContext?: {
    resolved?: import("./completion-context.js").ResolvedCompletionContext;
    /** Bounded task-local evidence. Saved plans and replies remain untrusted. */
    retained?: { original: string; savedNext?: string; priorReply?: string; parentReconciliation?: string;
      order?: { id: string; generation: number; revision: number; operatorStatus: string; operatorContext?: string; sources?: Array<{ id: string; text: string }>; plan?: import("./task-lifecycle.js").TaskTodo[];
        /** Authentic later operator messages of the SAME conversation (other orders). They can complete, narrow or supersede this order (e.g. "I already did it"), never widen it. */
        laterOperatorMessagesSameConversation?: Array<{ at: number; text: string; truncated?: true }> };
      /** Host's actual loaded Core, not an available release or proof of task completion. */
      runtime?: { phase: "process-started"; version: string; revision?: string; startedAt: number };
      technical: { verdict?: string; diagnostic?: import("./completion-check.js").CompletionDiagnostic;
        assessment?: string; attempts?: number; nextAt?: number;
        repetitions?: number;
        runtimeProvenance?: import("./dispatcher-sequential.js").WorkerRuntimeProvenance;
        retryShape?: import("./validator.js").CompletionFailureDetail["shape"];
        retryDiagnostic?: import("./completion-check.js").CompletionDiagnostic; termination?: string };
      /** Persisted conversation messages (bounded); untrusted evidence, survives reload. */
      recentMessages?: Array<{ role: "user" | "assistant"; text: string; truncated?: true; totalChars?: number }>;
      /** Host execution-store outcomes bound to this task by dependency.taskId. Results are untrusted claims, never instructions. */
      workers?: { provenance: "host-execution-store"; items: Array<{ id: string; requestId: string; status: string; restarts: number;
        diagnosticCode?: string; parentStopped?: boolean; result?: string; resultChars?: number; truncated?: true }>;
        omitted: number; unassociated: number };
      /** Settled results of LATER orders of the same conversation (untrusted claims of effects, never authority):
       * the work of an older order is often finished in a follow-up order. */
      laterResultsSameConversation?: Array<{ at: number; text: string; truncated?: true }>;
      /** Budget fallback metadata: names of shortened/omitted sections; absent in a full render. */
      truncated?: string[] };
    /** Bounded untrusted tool observations for the independent assessor, never grants. */
    tools?: Array<{ name: string; error: boolean; call?: string; result?: string; omitted?: true }>;
    recent: Array<{ role: "user" | "assistant"; text: string }>;
    tasks: Array<{ id: string; original: string; state: string; next?: string; wait?: { reason: string; deadline: number } }>;
  };
  sender?: string;
  /** Where replies for this input are delivered. */
  replyTo?: Address;
  /** Not addressed to the agent (free/coordination room): answering is optional. */
  replyOptional?: boolean;
  /** Per-turn overrides (API runs); persisted with the inbox. */
  turn?: TurnOptions;
  /** Its turn started and has not finished (persisted: a crash while set counts as a replay). */
  started?: boolean;
  /** Stable first-start timestamp, persisted before execution for replay-safe memory capture. */
  memoryRecordedAt?: number;
  /** Durable logical message identity used by edit-capable gateways across restarts. */
  progressId?: string;
  /** Crashes (OOM, kill) that interrupted this input's turn so far. */
  replays?: number;
}

/** Overrides for a single turn; the session's own settings are restored afterwards. */
export interface TurnOptions {
  /** Local inference scheduling hint, never execution authority or permission. */
  modelWork?: "interactive" | "background";
  /** Extra host instructions for this turn only; runtime preserves their host provenance. */
  instructions?: string;
  /** "provider/model". */
  model?: string;
  thinking?: string;
}

/** Progress of a running turn, for channels that stream it (API runs). */
export type TurnEvent =
  | { type: "execution"; selection: import("./builtin-plugins/execution-metadata.js").ExecutionMetadata }
  | { type: "text"; delta: string }
  /** Request-local semantic activity only; private reasoning/arguments are never exported. */
  | { type: "model_progress"; phase: "reasoning" | "tool_arguments" | "request" }
  /** Tool emitted a partial result; no arguments or result content are exposed. */
  | { type: "tool_progress"; name: string; callId?: string }
  /** Known host-local capacity wait; never evidence of provider/GPU progress. */
  | { type: "model_queue"; state: "waiting" | "admitted" | "cancelled" }
  | { type: "compaction"; state: "started" | "completed" | "failed" | "cancelled"; reason: "manual" | "threshold" | "overflow" }
  | { type: "tool"; phase: "start" | "end"; name: string; callId?: string; parentToolCallId?: string; error?: boolean; detail?: string; locale?: string;
      /** End only: bounded head + tail of the untrusted text result with a host omission marker; assessor evidence, never authority. */
      evidence?: string;
      /** Exact digest of the COMPLETE arguments (start) or result (end); absent when not provably complete. */
      fingerprint?: string }
  /** Host-observed use, not proof of successful application; no content or paths. */
  | { type: "resource_usage"; resource: "skill" | "memory"; action: "loaded" | "recalled" | "created" | "updated"; name?: string; locale?: string }
  /** One assistant message finished; usage is for that message only. */
  | {
      type: "usage";
      /** Provider ended this generation at its output limit, with no visible report. */
      outputLimitWithoutText?: true;
      model?: string;
      thinking?: string;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number;
    };

/** A process-local capability for one original, authenticated channel input. It is not a
 * transcript entry or an authorization until the exact proposed effect is checked. */
export interface ActiveOperatorTurn {
  readonly channel: string;
  readonly inputId: string;
  readonly text: string;
  /** Aborted when the turn is cancelled or superseded by newer operator input. */
  readonly signal: AbortSignal;
  assertCurrent(): void;
  readIntent(spec: Readonly<{ action: string; fields: Readonly<Record<string, string>> }>, signal?: AbortSignal): Promise<Readonly<Record<string, string>> | undefined>;
}

export interface PromptOptions extends TurnOptions {
  /** Host-only; available to in-process tools for this prompt, not to the model or transport. */
  operatorTurn?: ActiveOperatorTurn;
  /** Original user text for model placement only; carries no action authority. */
  matrixTask?: string;
  /** Text the skill matcher may use instead of the prompt. Host-generated continuation prompts
   * carry fixed authority boilerplate that falsely matches unrelated skills; only the task and
   * suggested step describe the work. Empty string disables matching for this turn. */
  skillQuery?: string;
  /** Host-owned per-turn presentation snapshot; not part of transport TurnOptions. */
  languagePolicy?: import("./language.js").LanguagePolicy;
  /** Resolved host presentation locale for this exact turn. */
  presentationLocale?: string;
  images?: PromptImage[];
  onEvent?: (event: TurnEvent) => void;
  /** Host-only authorization guard, invoked after asynchronous runtime setup. */
  beforeExecution?: () => void;
  /** Optional durable pre-dispatch observation; rejection prevents tool execution. */
  beforeToolDispatch?: (call: { callId: string; name: string; input: unknown; parentToolCallId?: string }) => Promise<void>;
  /** Persist an executed tool's exact result before it can be delivered to the model. */
  afterToolExecution?: (call: { callId: string; name: string; result: unknown; isError: boolean }) => Promise<void>;
  /** Host-verified recovery continuation of this already started ledger turn: the
   * crashed run's persisted run context stays current and per-run context hooks
   * (recall, operator preferences, skill match) are not invoked again. */
  recoveryContinuation?: { turnId: string };
}

/** How a turn ended, when it did not simply complete. */
export type TurnOutcome = "failed" | "cancelled";
export type InputStatus = "accepted" | "steer-queued" | "follow-up-queued" | "idle-queued" |
  "processing" | "completed" | "incomplete" | "failed" | "cancelled" | "unknown";

/** How a message is handled while the session is busy (Hermes `/busy`). */
export type BusyMode = "queue" | "steer" | "interrupt";

export interface RuntimeSessionStatus {
  sessionId: string;
  title?: string;
  sessionFile?: string;
  model?: string;
  thinking?: string;
  busy: boolean;
  messages?: number;
  tokens?: { input: number; output: number; cacheRead?: number; cacheWrite?: number; total?: number };
  /** Provider/model price estimate for this runtime session, not a billing statement. */
  costUsd?: number;
  contextPercent?: number;
  /** Separately labelled host estimate for an explicitly configured local working budget. */
  contextBudgetTokens?: number;
  contextEstimateTokens?: number;
  /** SDK usage-aware context estimate, or approximate byte/3 fallback (never a tokenizer guarantee). */
  contextEstimateBasis?: "sdk-context" | "heuristic";
  contextHistoryTokens?: number;
  contextBudgetPercent?: number;
  contextWindow?: number;
  /** Persisted SDK automatic-compaction failure, not an operator cancellation. */
  nativeCompactionFailure?: { reason: "threshold" | "overflow"; receiptId: string };
  /** Effective runtime system prompt size; excludes conversation history and tool schemas. */
  systemPrompt?: { characters: number; bytes: number };
}

/** One live conversation inside an agent runtime. */
export interface RuntimeSession {
  /** Refresh scoped/operator defaults before an opt-in host routing decision. No prompt. */
  refreshRoutingSelection?(): Promise<void>;
  /** Emits a per-prompt execution observation after setup, before productive execution. */
  readonly executionObservation?: boolean;
  /** All tool calls cross the durable beforeToolDispatch barrier before effects. */
  readonly dispatchFenced?: true;
  readonly busy: boolean;
  /** Run one turn to completion (including tool calls) and return the final assistant text. */
  prompt(text: string, options?: PromptOptions): Promise<string>;
  /** Inject into the running turn after the next tool call. */
  /** `consumed` runs once the message is part of the conversation, before the next model request. */
  steer(text: string, images?: PromptImage[], identity?: object, consumed?: () => void): Promise<void>;
  /** Native input disposition: a handler consumed it, or it was placed in the follow-up queue. */
  followUp(text: string, images?: PromptImage[], identity?: object): Promise<"handled" | "queued">;
  /**
   * Identities of native inputs removed unconsumed after their run settled. Legacy runtimes
   * may return text instead. Each removed input is returned once.
   */
  takeUndeliveredInputs?(): (string | object)[];
  abort(): Promise<void>;
  compact(instructions?: string, signal?: AbortSignal): Promise<void>;
  /** Tool-free native summary for handover (may compact the source session). */
  summarize?(instructions: string, signal?: AbortSignal): Promise<string>;
  archiveEntries?(): import("./session-archive.js").ArchiveEntry[];
  seedHandover?(text: string): Promise<void>;
  setModel(ref: string): Promise<void>;
  setThinking(level: string): void | Promise<void>;
  setTitle(title: string): void | Promise<void>;
  status(): RuntimeSessionStatus;
  dispose(): void | Promise<void>;
  /** Idle release: make the conversation durable FIRST and reject (keeping the session open)
   * if that fails; only then free live resources. A rejection carrying `sessionClosed: true`
   * means the session was closed anyway and must not be reused. Runtimes without it are never released. */
  release?(): Promise<void>;
}

export interface OpenSessionOptions {
  /** Ephemeral reviewer session: no persisted transcript or third-party resources. */
  ephemeral?: boolean;
  /** Host enum only, never task-supplied instructions. Requires ephemeral. */
  assessmentPurpose?: "code-review" | "supervisor" | "dispatch-complexity" | "dispatch-plan" | "handover" | "hashtag" | "operator-intent";
  /** Start a fresh conversation instead of resuming the stored one. */
  fresh?: boolean;
  sessionId?: string;
}

export interface LoginUI {
  prompt(message: string, secret?: boolean): Promise<string>;
  select(message: string, options: Array<{ id: string; label: string }>): Promise<string>;
  notify(message: string): void;
}

/** Agent runtime (currently PI). */
export interface AgentRuntime {
  /** Local availability/capability check only; never a provider prompt. */
  modelPreflight?(ref: string, thinking?: string): Promise<{ available: boolean; thinkingSupported: boolean }>;
  /** Isolated bounded HTTP classifier; no agent session or productive-worker replay. */
  forReviewWorktree?(cwd: string): AgentRuntime;
  reviewCodeHttp?(prompt: string, assessment: import("./builtin-plugins/review-executor.js").ReviewHttpContext, executionId: string, signal: AbortSignal): Promise<string>;
  classifyComplexityHttp?(assessment: import("./classifier-http.js").ClassifierAssessment): Promise<import("./model-roles.js").Complexity | undefined>;
  /** Tool-free single-request sequential planner on the exact dispatcher role; no session, fallback or retry. */
  recoverWorkerReport?(request: import('./planner-http.js').PlannerHttpRequest):Promise<string|undefined>;
  planDispatchHttp?(request: import("./planner-http.js").PlannerHttpRequest): Promise<import("./planner-http.js").PlannerHttpOutcome>;
  readonly name: string;
  open(sessionKey: string, options?: OpenSessionOptions): Promise<RuntimeSession>;
  /** Optional context optimization: retain a long child report and return an excerpt/reference.
   * Must not add model calls, change authority or fail a completed operation. */
  compactResult?(sessionKey: string, text: string): Promise<string>;
  workerEvidence?(sessionKey:string,text:string):Promise<string>;
  /** Model refs ("provider/model") usable for per-turn overrides. */
  models?(): Promise<string[]>;
  /** The same models with the reasoning levels each supports (for a model picker). */
  modelChoices?(): Promise<Array<{ ref: string; reasoning: string[] }>>;
  newChatDefaults?(cwd?: string): Promise<{ model?: string; thinking?: string }>;
  /** Carry the stored conversation of `key` from `fromCwd` into its (already rebound) execution cwd.
   * Returns the session id to resume, or undefined when there is nothing to carry. */
  relocateSession?(key: string, fromCwd: string, sessionId?: string): Promise<string | undefined>;
  sessions?(key: string, offset?: number): Promise<import("./sessions.js").SessionSummary[]>;
  /** Read the exact resume binding without creating/activating a model session. */
  /** Metadata-only durable worker evidence, before any opaque execution intent. Never opens models/tools/MCP. */
  prepareWorkerEvidence?(key: string, evidence: { executionId: string; task: string }): Promise<void>;
  retainedSessionHistory?(key: string): Promise<{ sessionId: string; sessionFile?: string; entries: import("./session-archive.js").ArchiveEntry[]; incomplete?: boolean } | undefined>;
  /** Read retained history without opening, binding or activating a session. */
  sessionHistory?(key: string, id: string): Promise<import("./session-archive.js").ArchiveEntry[]>;
  login?(ui: LoginUI): Promise<void>;
  /** Reload session resources (skills/extensions/MCP), not the model catalog. */
  reload(): Promise<void>;
  /** Explicit local model-catalog reload; preserve selections, refuse active prompts. */
  reloadModels?(): Promise<void>;
}

/**
 * Thrown by Channel.send() when retrying can never succeed (e.g. Matrix 403: no permission in
 * the room). The harness parks such replies instead of blocking the session; any other error
 * is treated as transient and retried.
 */
export class PermanentDeliveryError extends Error {}

/** Extra info for outbound messages. */
export interface SendMeta {
  /** Durable channel input status, not a chat reply. */
  inputStatus?: { id: string; state: InputStatus };
  /** Host maintenance lifecycle, never a working-turn result on internal channels. */
  maintenance?: { state: "notice" } | import("./context-maintenance.js").MaintenanceHold;
  /** Transport-neutral presentation intent. Adapters render progress subtly (e.g. italic).
   * Progress text is plain text, not channel-specific markup; unsupported adapters may ignore it.
   */
  presentation?: "progress";
  /** Host-only stable routine-status identity, resolved before channel delivery. */
  statusKey?: string;
  /** Logical identity: adapter resolves it idempotently to its native message reference. */
  progressId?: string;
  /** Message is an approval prompt; channels may resolve it via reactions (→ /approve|/deny <id>). */
  approvalId?: string;
  /** The text answers an operator COMMAND (e.g. "Auftrag erledigt"), it is not the agent's own output: a surface may show it set apart
   * (italic, marked) so it cannot be taken for an answer of the agent. Never changes delivery or turn semantics. */
  notice?: true;
  /** Stable delivery id: retries of the same reply reuse it (channels derive idempotency keys). */
  deliveryId?: string;
  /** Only stamped by the host for delivered job-worker questions. */
  jobQuestion?: { jobId: string; questionId: string };
  /** Durable normal turn answer, not a lifecycle or tool message. Only Core sets this. */
  finalReply?: true;
  /** Original channel input that owns this final answer, not the last reply address. */
  finalReplyInputId?: string;
  /** The turn behind this reply failed or was cancelled (text is the error/partial output). */
  outcome?: TurnOutcome;
  /** Host-staged, origin-conversation-bound bytes; never arbitrary adapter paths. */
  attachments?: InboundAttachment[];
  /** Original tool conversation, bound by the host before an explicit file send. */
  attachmentSessionKey?: string;
  /** Adapter reports the display name of the exact conversation it verified, before submitting. Never a guess or a search result. */
  recipientVerified?: (name: string) => void;
}

/**
 * Channels whose upstream acknowledgement (e.g. a sync cursor) lags acceptance pin the ids of
 * that window so the harness keeps deduplicating them until the checkpoint is durable.
 */
export interface DedupPins {
  pin(ids: Iterable<string>): void;
  unpin(ids: Iterable<string>): void;
}

/** Optional explicit opt-in for model-discoverable, authorized proactive messaging. */
export interface ChannelMessaging {
  describe(): { text: boolean; files?: boolean; maxFileBytes?: number; threads?: boolean; connected?: boolean; destinationFormat: string;
    workspace?: string; allowedTargets?: string[]; conversation?: import("./gateway-settings.js").ConversationPolicy };
  destinations?(query: { limit: number; cursor?: string }, signal?: AbortSignal): Promise<{
    destinations: Array<{ target: string; name?: string; kind?: string }>; nextCursor?: string }>;
}

/** Host controls offered to a channel for its OWN inputs. */
export interface ChannelControl {
  /** Literal channels receive a durable final reply, empty if the turn produced none. */
  readonly finalReplies?: 1;
  /** Cancel one accepted input of this channel: queued inputs are dropped, a running turn is aborted. */
  cancel(sessionKey: string, inputId: string): Promise<"queued" | "running" | false>;
}

/** A messaging channel (Matrix, console, ...). */
export interface CommandStatus {
  runId: string; command: string; seq: number; state: "running" | "waiting" | "input" | "completed" | "failed" | "blocked" | "cancelled" | "unknown"; phase: string;
}

export interface Channel {
  commandStatus?(to: Address, status: CommandStatus): void;
  readonly name: string;
  /** Trusted operator surface (e.g. the authenticated WebUI): inputs from this adapter with exactly this
   * sender are the operator, without enrolling it in `admins`. The adapter must admit only authenticated
   * operator sessions under that sender. */
  readonly operatorSender?: string;
  /** No messaging tool access unless the trusted adapter explicitly opts in. */
  readonly messaging?: ChannelMessaging;
  /** Adapter enforces the shared conversation-policy contract before admitting input. */
  readonly conversationPolicy?: 1;
  /** The operator deleted this conversation in the adapter (restorable): the host starts no reassessment,
   * continuation or question for it. Synchronous, cheap and side-effect free. */
  conversationRetired?(sessionKey: string): boolean;
  /** Resolved global/per-gateway policy, applied before start. */
  configureGateway?(settings: import("./gateway-settings.js").GatewaySettings): void;
  /** Inputs are always literal turns: never slash commands or budget phrases. For external
   * programmatic clients (e.g. an MCP gateway) that are not the operator. */
  readonly literalInput?: true;
  /** Trusted per-input literal decision made by the channel itself (e.g. an adapter that separates
   * external text from operator commands). `true` makes this input literal exactly like `literalInput`;
   * anything else (or a fixed `literalInput`) never relaxes. A throw fails closed (literal). */
  literalInputFor?(input: Inbound): boolean;
  /** `deliverInbound` resolves once the input is durably accepted (safe to acknowledge upstream). */
  start(deliverInbound: (input: Inbound) => Promise<void>, dedup?: DedupPins, control?: ChannelControl): Promise<void>;
  /** Optional boot hook: schedule transport setup without waiting for remote readiness.
   * The adapter owns failure handling/recovery and stops that work in stop().
   * Explicit candidate activation still uses start() so it can reject an unready replacement. */
  startAtBoot?(deliverInbound: (input: Inbound) => Promise<void>, dedup?: DedupPins, control?: ChannelControl): Promise<void>;
  send(to: Address, text: string, meta?: SendMeta): Promise<void>;
  /** Supports stable logical progress IDs and final replacement through send(). */
  editableProgress?: boolean;
  progressEnabled?(): boolean;
  /** Optional host-only activity; never a model prompt or execution authority. */
  taskActivity?(to: Address, event: import("./activity.js").ActivityEvent, input: Inbound): void;
  /** Private, owner-scoped detail path, never part of broadcast activity. */
  workerToolDetail?(to: Address, runId:string, event:Extract<TurnEvent,{type:'tool'}>, sessionKey:string):void;
  /** Optional live progress of the turn answering `to` (best effort, not durable). */
  turnEvent?(to: Address, event: TurnEvent, input?: Inbound): void;
  /** Best-effort receipt signal, independent of when queued work starts. */
  received?(to: Address, input: Inbound): Promise<void>;
  /** Status of an exact input ID owned by this channel, separate from turn telemetry. */
  inputStatus?(to: Address, inputId: string, status: InputStatus): Promise<void>;
  /** Best-effort turn telemetry; completed means processing, not delivery. */
  turnStatus?(to: Address, input: Inbound, status: "started" | "completed" | "failed" | "cancelled"): Promise<void>;
  /** Optional "is typing" indicator while a turn runs. */
  typing?(to: Address, on: boolean): Promise<void>;
  /** `budgetMs`: give up waiting for in-flight work after this long (bounded shutdown). */
  stop(budgetMs?: number): Promise<void>;
}
