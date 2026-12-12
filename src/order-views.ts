import type { ExecutionStore } from "./execution.js";
import type { HostOrders, OrderView } from "./plugins.js";

const MAX_ORDERS = 12, MAX_STEPS = 60, MAX_TEXT = 300;
const clip = (value: unknown, length: number): string => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, length);

/** What a plugin may see of the operator's orders: the orders bound to ONE conversation, as plain bounded data (no sources, receipts or
 * authority). Read-only; closing or reopening an order stays with the operator command. */
export function orderViews(store: Pick<ExecutionStore, "tasks" | "sessionTaskIds"> & Partial<Pick<ExecutionStore, "turnCarrierTaskIds">>, runtime: (id: string) => string | undefined = () => undefined,
  unresolved: (id: string) => NonNullable<OrderView["unresolvedActions"]> = () => [], backgroundOnly = false,
  questions: (key: string, id: string, generation: number) => NonNullable<OrderView["questions"]> = () => []): HostOrders {
  return {
    ...(backgroundOnly ? { backgroundJobs: true as const } : {}),
    list(sessionKey: string): OrderView[] {
      const own = store.sessionTaskIds(sessionKey);
      // A chat-turn carrier is the chat turn itself (its delegated work shows as Dispatcher runs), never a job or order.
      const carriers = store.turnCarrierTaskIds?.(sessionKey) ?? new Set<string>();
      const orders = store.tasks().filter(task => own.has(task.id) && !carriers.has(task.id) && (!backgroundOnly || task.backgroundJob));
      const open = orders.filter(task => task.operatorStatus === "open").slice(-MAX_ORDERS);
      const closed = orders.filter(task => task.operatorStatus !== "open");
      const remaining = MAX_ORDERS - open.length;
      const selected = new Set([...open, ...(remaining ? closed.slice(-remaining) : [])]);
      return orders.filter(task => selected.has(task)).map(task => {
        const live = task.operatorStatus === "open" ? safe(runtime, task.id) : undefined;
        return ({
        id: clip(task.id, 80), status: task.operatorStatus, original: clip(task.original, MAX_TEXT), at: task.lastOperatorAt,
        // What the agent is doing with an open order right now, and which operator command (/orders start|stop) applies.
        ...(task.backgroundJob ? { backgroundJob: true as const, jobState: task.operatorStatus !== "open" ? "ended" as const : jobState(live), ...(live ? { runtime: clip(live.replace(/\s+–\s+\/orders start$/, ""), 80) } : {}),
          questions: task.operatorStatus === "open" ? questions(sessionKey, task.id, task.generation).slice(0, 20).map(q => ({ id: q.id, text: clip(q.text, 800) })) : [] }
          : task.operatorStatus === "open" ? orderState(live) : {}),
        unresolvedActions: unresolved(task.id).slice(0, MAX_STEPS).map(action => ({ turnId: clip(action.turnId, 128), id: clip(action.id, 128), name: clip(action.name, 128), state: action.state })),
        steps: (task.plan ?? []).slice(0, MAX_STEPS).map(step => ({ id: clip(step.id, 80), title: clip(step.title, MAX_TEXT), status: step.status === "running" && !["läuft", "Worker aktiv"].includes(live ?? "")
          ? live === "wartet" || live?.startsWith("angehalten") ? "waiting" as const : "open" as const : step.status })),
      }); });
    },
  };
}

function jobState(runtime: string | undefined): NonNullable<OrderView["jobState"]> {
  switch (runtime) {
    case "geplant": return "scheduled";
    case "pausiert": return "paused";
    case "eingereiht": return "queued";
    case "läuft": case "Worker aktiv": return "running";
    case "wartet": return "waiting";
    case "fertig": return "finished";
    case "gestoppt": return "stopped";
    default: return "held";
  }
}

/** A failing runtime probe hides that order's state, never the list. */
function safe(runtime: (id: string) => string | undefined, id: string): string | undefined {
  try { return runtime(id); } catch { return undefined; }
}

function orderState(state: string | undefined): Pick<OrderView, "runtime" | "actions"> {
  if (!state) return {};
  const runtime = clip(state.replace(/\s+–\s+\/orders start$/, ""), 80);
  const actions: Array<"start" | "stop"> = state === "gestoppt" || state.startsWith("angehalten") ? ["start"]
    : state === "läuft" || state === "eingereiht" || state === "aktiv" || state === "wartet" || state === "Worker aktiv" || state === "Prüfung ausstehend" ? ["stop"] : [];
  return { runtime, actions };
}
