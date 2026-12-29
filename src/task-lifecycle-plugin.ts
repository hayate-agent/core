import { createHash, randomUUID } from "node:crypto";
import type { Inbound } from "./types.js";
import type { Harness } from "./harness.js";
import type { PluginModule } from "./plugins.js";
import { renderTask, withSettledTodos, type TaskTodo } from "./task-lifecycle.js";
import type { TaskLifecycleVerdict } from "./task-lifecycle-review.js";

type JobTurn = Pick<Inbound, "source" | "operatorSurface" | "literal" | "explicitBackgroundJob" | "sessionKey" | "taskRef">;

/** Model visibility only. The harness still verifies ownership and live parent state on every call. */
export function offersBackgroundJobs(input: JobTurn): boolean {
  if (input.literal || /^(dispatch|subagent):/.test(input.sessionKey)) return false;
  return !!input.taskRef || (input.source === "channel" && input.operatorSurface === true && !input.explicitBackgroundJob);
}

export function backgroundJobGuidance(input: JobTurn): string {
  if (!offersBackgroundJobs(input)) return "";
  return "Background jobs are available via plugin_background_job for deferred one-time work: delayed follow-ups or work that should start later, including follow-ups you identify for work already assigned. The operator does not need to ask for a job explicitly. Work that should start now belongs in this turn or, when larger, to Dispatcher workers (plugin_dispatch). Confirm scheduling only after a successful tool receipt.";
}

/** Thin Core command/tool surface; it does not own state or schedule a judge loop. */
export function taskLifecyclePlugin(harness: Harness, authorize: (key: string, proposal: object, signal?: AbortSignal) => Promise<TaskLifecycleVerdict>,
  inspectAll: (key: string) => boolean = () => false,
  closeByEvidence?: (key: string, proposal: { order: object; evidence: string }, signal?: AbortSignal) => Promise<TaskLifecycleVerdict>,
  routePlan?: (key: string, requestId: string, original: string, signal?: AbortSignal) => Promise<{ id: string; status: string }>): PluginModule {
  return { apiVersion: 1, activate(api) {
    const store = harness.opts.executionStore;
    if (!store) throw Error("Task lifecycle store required");
    if (harness.opts.taskLifecycle?.explicitChatJobs) api.registerTool({
      name: "plugin_background_job",
      description: "Create and manage background jobs in this conversation. action defaults to create for compatibility. Use list or status to inspect, pause or resume at checkpoints, stop to end a job, and steer to update an idle job. Use requestId for create, resume and stop; reuse it for identical retries. Work that should start now belongs in this turn or a Dispatcher worker.",
      parameters: { type: "object", additionalProperties: false, properties: {
        action: { type: "string", enum: ["create", "list", "status", "pause", "resume", "stop", "steer"] },
        task: { type: "string", minLength: 1, maxLength: 4000 },
        delayMs: { type: "integer", minimum: 0, maximum: 2592000000 },
        requestId: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,100}$" },
        id: { type: "string", minLength: 1 },
        text: { type: "string", minLength: 1, maxLength: 4000 },
      } },
      async execute(args, ctx) {
        if (ctx.signal?.aborted) throw Error("Cancelled background-job request");
        const action = args.action ?? "create";
        if (action === "create") {
          if (typeof args.task !== "string" || typeof args.delayMs !== "number" || typeof args.requestId !== "string") throw Error("Create requires task, delayMs and requestId");
          return JSON.stringify(await harness.scheduleConversationJob(ctx.sessionKey, args.task, args.delayMs, args.requestId));
        }
        if (!["list", "status", "pause", "resume", "stop", "steer"].includes(String(action))) throw Error("Invalid background-job action");
        return JSON.stringify(await harness.agentBackgroundJob(ctx.sessionKey, action as "list" | "status" | "pause" | "resume" | "stop" | "steer", args));
      },
    });
    if (!harness.opts.taskLifecycle?.explicitChatJobs) api.registerCommand({ name: "orders", admin: true,
      help: "Orders: /orders [all|show <id>|start <id>|stop <id>|done <id>|reopen <id>]. In a WebUI/workspace chat the list shows that chat's orders; /orders all and messengers show all. start continues a paused order (fresh independent check), stop ends its work but keeps it open. Operator completion overrides technical validation.",
      async run(args, ctx) {
        if (!ctx.operatorAuthorized || ctx.source !== "channel") throw Error("Authentic operator command ingress required");
        const [action, id, ...extra] = args.trim().split(/\s+/);
        const list = (tasks: ReturnType<typeof store.tasks>) => tasks.slice(-20).map(t => {
          const runtime = t.operatorStatus === "open" ? harness.orderRuntime(t.id) : undefined;
          return `${t.id} · ${t.operatorStatus}${runtime ? ` · ${runtime}` : ""} · ${t.original.slice(0, 140)}`;
        }).join("\n");
        if (action === "all" && id === undefined) return list(store.tasks()) || "Keine gespeicherten Aufträge.";
        if (!args.trim()) {
          // A WebUI/workspace chat is one of many conversations: list only its own orders. Messengers list all.
          if (!ctx.chatSurface) return list(store.tasks()) || "Keine gespeicherten Aufträge.";
          const own = store.sessionTaskIds(ctx.sessionKey);
          return list(store.tasks().filter(t => own.has(t.id))) || "Keine Aufträge in diesem Chat. /orders all zeigt alle.";
        }
        const task = store.coreTask(id);
        if (!task || extra.length) throw Error("Use /orders show|start|stop|done|reopen <exact-id>");
        if (action === "show") { const runtime = harness.orderRuntime(id); return renderTask(task) + (runtime ? `\nLaufzeit: ${runtime}` : ""); }
        if (action === "start" || action === "stop")
          return harness.operatorOrderControl(id, action, `command:${createHash("sha256").update(ctx.inputId ?? randomUUID()).digest("hex").slice(0, 40)}`, (ctx.sender ?? "operator").slice(0, 256));
        if (action !== "done" && action !== "reopen") throw Error("Use /orders show|start|stop|done|reopen <exact-id>");
        return harness.operatorTaskDecision(id, action === "done" ? "close" : "reopen", `command:${ctx.inputId ?? randomUUID()}`, args, ctx.sessionKey, undefined, ctx.operatorSeq);
      },
    });
    api.registerTool({ name: "plugin_tasks",
      description: "Core agent-wide operator orders, independent of sessions and Dispatcher. Use list/show to inspect; close/reopen/clarify for an actual current operator instruction (including clear natural-language completion), never a validator/worker suggestion. In an automatic continuation, close (never reopen/clarify) is allowed only with `evidence` of the verified completed outcome: an independent check must confirm it, the host then closes and notifies the operator, who can veto with /orders reopen <id>. Clarify reuses the existing original order rather than creating another 'Weiter' mandate. For complex work propose-plan when useful. In a normal chat turn (no stored order) propose-plan keeps the chat's own checklist: todos {id,title,status} (kind/sourceId optional), saved at once, shown with show. For a stored order use execution=checklist. Existing ids retain kind and sourceId when omitted. New todos default to kind=work; with multiple sources choose the exact sourceId from show. A checklist never delegates. Done/omitted todos need outcome evidence. Settled (done/omitted) todos are immutable: omit them from later proposals (they are kept automatically) or resend them unchanged; every unfinished todo must be included. Each todo needs a checkable end; never retitle an unfinished todo as a rolling cursor (settle it and add a new one). When an independent check confirms the order is complete, the host closes it itself with one notice. Changes are proposals, checked against operator scope and committed only at successful turn settlement. Simple questions need no plan. Never repeatedly validate closed tasks or reopen them on restart.",
      parameters: { type: "object", properties: {
        action: { type: "string", enum: ["list", "show", "close", "reopen", "clarify", "propose-plan"] },
        execution: { type: 'string', enum: ['checklist','dispatch'], description: 'Default checklist: save only, including updates and stored orders. dispatch: ONLY a new authenticated plain chat request with at least two new todos, ALL status=open (not running). Submits once; never follow with another submit.' },
        id: { type: "string" }, evidence: { type: "string", maxLength: 8000, description: "close in an automatic continuation: concrete verified outcome evidence; an independent check must confirm completion" }, plan: { type: "array", maxItems: 48, items: { type: "object", properties: {
          id: { type: "string" }, title: { type: "string" }, kind: { type: "string", enum: ["memory-research", "skill-research", "source-research", "internet-research", "work", "verification", "skill-check", "skill-change", "delivery"] },
          status: { type: "string", enum: ["open", "running", "waiting", "done", "omitted"] }, sourceId: { type: "string" }, outcome: { type: "string" },
        }, required: ["id", "title", "status"], additionalProperties: false } },
      }, required: ["action"], additionalProperties: false },
      async execute(args, ctx) {
        if (/^(dispatch|subagent):/.test(ctx.sessionKey)) throw Error("Task lifecycle is parent-owned");
        if (args.execution === 'dispatch') {
          const input = harness.sessions.get(ctx.sessionKey)?.current;
          if (input && harness.opts.coordinating?.(input) && args.action === 'propose-plan' &&
              Array.isArray(args.plan) && args.plan.some(p => p.status !== 'open'))
            throw Error('No dispatch submitted. Only all-open new plans can start work. Use execution=checklist for updates. Check prior work before delegating authorized outstanding work once via plugin_dispatch.');
          if (!routePlan || args.action !== 'propose-plan' || !input?.id || input.source !== 'channel' || !input.operatorSurface || !harness.chatPlanTurn(ctx.sessionKey) ||
              !Array.isArray(args.plan) || args.plan.length < 2 || args.plan.some(p => p.status !== 'open') || input.attachments?.length || input.literal || input.replyOptional)
            throw Error('Immediate plan routing requires a new authenticated multi-step chat request; inspect existing work before submitting.');
          const requestId = 'plan:' + createHash('sha256').update(input.id).digest('hex');
          await harness.proposeChatPlan(ctx.sessionKey, args.plan);
          ctx.signal?.throwIfAborted();
          if (harness.sessions.get(ctx.sessionKey)?.current !== input) throw Error('Operator turn changed');
          const coordinating = harness.opts.coordinating?.(input);
          const assignment = coordinating ? args.plan.map(item => item.title).join("\n") : input.text;
          const receipt = await routePlan(ctx.sessionKey, requestId, assignment, ctx.signal);
          return JSON.stringify({ dispatch: receipt.id, status: receipt.status,
            ...(coordinating ? { submittedTodoIds: args.plan.map(item => item.id) } : {}),
            note: 'Host owns execution. Do not duplicate. Results return to Main.' +
              (coordinating ? ' ALL listed todos were submitted together, not just the first. Open means unverified, not unassigned. Never submit the later items again.' : '') });
        }
        // Jobs mode: a plain chat turn has no stored order. Its plan is the chat's own working checklist
        // (saved immediately, carries no authority), so planning works in every normal conversation.
        if (harness.chatPlanTurn?.(ctx.sessionKey) && ["propose-plan", "show", "list"].includes(String(args.action)) && (args.action !== "show" || args.id === undefined)) {
          if (args.action === "propose-plan") {
            const plan = await harness.proposeChatPlan(ctx.sessionKey, args.plan);
            const open = plan.filter(t => t.status !== "done" && t.status !== "omitted").length;
            return `Chat plan saved: ${plan.length} todos, ${open} unfinished. Update statuses with propose-plan as you work (done/omitted need an outcome).`;
          }
          if (args.action === "show") return JSON.stringify({ chatPlan: harness.chatPlan(ctx.sessionKey) ?? [],
            planDispatch: harness.chatPlanDispatch(ctx.sessionKey) });
        }
        const session = harness.sessions.get(ctx.sessionKey);
        const input = session?.current;
        const bound = new Set((session?.tasks ?? (session?.task ? [session.task] : [])).map(t => t.taskRef?.id));
        // A generated continuation can retain the host-owned current order even
        // after its durable session task has settled and left the task queue.
        if (input?.taskRef && store.taskIsOpen(input.taskRef)) bound.add(input.taskRef.id);
        const visible = store.tasks().filter(t => inspectAll(ctx.sessionKey) || bound.has(t.id));
        if (args.action === "list" && harness.chatPlanTurn?.(ctx.sessionKey)) return JSON.stringify({ chatPlan: harness.chatPlan(ctx.sessionKey) ?? [],
          orders: visible.slice(-25).map(t => ({ id: t.id, generation: t.generation, revision: t.revision, operatorStatus: t.operatorStatus, original: t.original.slice(0, 1000) })) });
        if (args.action === "list") return JSON.stringify(visible.slice(-25).map(t => ({ id: t.id, generation: t.generation, revision: t.revision, operatorStatus: t.operatorStatus, original: t.original.slice(0, 1000) })));
        const task = visible.find(t => t.id === (args.id ?? input?.taskRef?.id));
        if (!task) throw Error("Exact stored task required");
        if (args.action === "show") return JSON.stringify(task);
        // Operator decision 2026-12-08 ("Option 1"): a generated continuation may close an order only
        // through an independent completion check of its evidence; reopen/clarify stay operator-only.
        if (input && !["channel", "api"].includes(input.source) && args.action === "close" && closeByEvidence) {
          const evidence = typeof args.evidence === "string" ? args.evidence.trim() : "";
          if (!evidence || evidence.length > 8000) throw Error("Closing in an automatic continuation requires `evidence` (1-8000 characters) of the completed outcome");
          const verdict = await closeByEvidence(ctx.sessionKey, { order: { id: task.id, generation: task.generation, revision: task.revision,
            original: task.original, sources: task.sources, technical: task.technical, plan: task.plan,
            // The same host-captured messages the automatic closure check sees: a correction is its own order in the store.
            laterOperatorMessagesSameConversation: store.laterOperatorInput(ctx.sessionKey, { id: task.id, generation: task.generation }) }, evidence }, ctx.signal);
          ctx.signal?.throwIfAborted();
          if (verdict !== true) {
            const reason = typeof verdict === "object" ? verdict.reason.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 300) : "";
            throw Error(`Independent completion check did not confirm closure${reason ? `: ${reason}` : ""}. The order stays open.`);
          }
          return harness.agentEvidenceClose(ctx.sessionKey, task.id, task.revision, evidence);
        }
        if (!input || !["channel", "api"].includes(input.source) && args.action !== "propose-plan") throw Error("Actual operator input required");
        if (args.action === "propose-plan" && (!input.taskRef || input.taskRef.id !== task.id ||
            input.taskRef.generation !== task.generation || !store.taskIsOpen(input.taskRef) || !Array.isArray(args.plan))) {
          throw Error("Plan must belong to the current open order");
        }
        // Resolve short operator follow-ups against authenticated orders of THIS
        // conversation, not just the newly enrolled complaint. Never use global
        // visibility or worker prose as additional authority.
        const own = store.sessionTaskIds(ctx.sessionKey);
        // The supervisor judges the complete plan: settled todos omitted by the
        // proposal are carried over unchanged. Structural validation (with the exact
        // todo and rule) runs when the plan is staged.
        // Match the optional tool fields without guessing an amendment or
        // masking an explicitly invalid value. Review and stage the same plan.
        const proposedPlan = args.action === "propose-plan" && Array.isArray(args.plan)
          ? withSettledTodos(task, args.plan.map(todo => {
              const prior = task.plan?.find(p => p.id === todo.id);
              const sourceId = todo.sourceId === undefined
                ? prior?.sourceId ?? (task.sources.length === 1 ? task.sources[0].id : undefined)
                : todo.sourceId;
              if (sourceId === undefined) throw Error(`Todo ${JSON.stringify(todo.id)}: multiple sources; use plugin_tasks show and specify the matching sourceId`);
              return { ...todo, sourceId, kind: todo.kind === undefined ? prior?.kind ?? "work" : todo.kind };
            }) as TaskTodo[])
          : undefined;
        let contextBytes = 0;
        const conversationOrders = store.tasks().filter(t => own.has(t.id) && t.id !== task.id && !t.scheduled)
          .slice(-8).reverse().map(t => ({ id: t.id, generation: t.generation, revision: t.revision,
            operatorStatus: t.operatorStatus, original: t.original.slice(0, 2000),
            sources: t.sources.slice(-4).map(s => ({ id: s.id, kind: s.kind, text: s.text.slice(0, 2000),
              ...(s.text.length > 2000 ? { truncated: true } : {}) })),
            ...(t.original.length > 2000 || t.sources.length > 4 ? { truncated: true } : {}) })).filter(t => {
              const bytes = Buffer.byteLength(JSON.stringify(t));
              if (contextBytes + bytes > 16000) return false;
              contextBytes += bytes; return true;
            }).reverse();
        const proposal = { action: args.action, conversationOrders, task: { id: task.id, generation: task.generation, revision: task.revision,
          operatorStatus: task.operatorStatus, original: task.original, sources: task.sources, technical: task.technical, plan: task.plan },
          ...(args.action === "propose-plan" ? { plan: proposedPlan, observed: harness.taskPlanEvidence(ctx.sessionKey) } : {}) };
        const contextRevisions = conversationOrders.map(t => [t.id, t.revision] as const);
        const allowed = await authorize(ctx.sessionKey, proposal, ctx.signal);
        ctx.signal?.throwIfAborted();
        if (harness.sessions.get(ctx.sessionKey)?.current !== input || store.coreTask(task.id)?.revision !== task.revision ||
            contextRevisions.some(([id, revision]) => store.coreTask(id)?.revision !== revision)) throw Error("Task or input changed during authorization");
        if (allowed === false || typeof allowed === "object") {
          const reason = typeof allowed === "object" ? allowed.reason.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 300) : "";
          const diagnostic = typeof allowed === "object"
            ? reason ? `supervisor reason (untrusted): ${reason}` : "supervisor provided no reason"
            : "authorization denied without a diagnostic (local or legacy authorizer)";
          throw Error(`Proposal not supported by current operator authority/outcomes; ${diagnostic}. For a short operator follow-up, inspect the original same-conversation order and use clarify on that order before planning. A plan rejection does not revoke existing operator authority or prevent in-scope diagnosis.`);
        }
        if (args.action === "propose-plan") {
          if (input.taskRef?.id !== task.id || !proposedPlan) throw Error("Plan must belong to the current open order");
          harness.proposeTaskPlan(ctx.sessionKey, proposedPlan);
          return "Planvorschlag vorgemerkt; wird erst mit dem Turn-Ergebnis dauerhaft übernommen (nicht in den Chat gepostet; einsehbar per /orders show).";
        }
        if (!["close", "reopen", "clarify"].includes(String(args.action))) throw Error("Invalid task lifecycle action");
        return harness.operatorTaskDecision(task.id, args.action as "close" | "reopen" | "clarify", input.id ?? `operator:${randomUUID()}`, input.text, ctx.sessionKey, input);
      },
    });
  } };
}
