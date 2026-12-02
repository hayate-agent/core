import type { ExecutionStore } from "./execution.js";
import type { HostOrders, OrderView } from "./plugins.js";

const MAX_ORDERS = 12, MAX_STEPS = 60, MAX_TEXT = 300;
const clip = (value: unknown, length: number): string => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, length);

/** What a plugin may see of the operator's orders: the orders bound to ONE conversation, as plain bounded data (no sources, receipts or
 * authority). Read-only; closing or reopening an order stays with the operator command. */
export function orderViews(store: Pick<ExecutionStore, "tasks" | "sessionTaskIds">): HostOrders {
  return {
    list(sessionKey: string): OrderView[] {
      const own = store.sessionTaskIds(sessionKey);
      return store.tasks().filter(task => own.has(task.id)).slice(-MAX_ORDERS).map(task => ({
        id: clip(task.id, 80), status: task.operatorStatus, original: clip(task.original, MAX_TEXT), at: task.lastOperatorAt,
        steps: (task.plan ?? []).slice(0, MAX_STEPS).map(step => ({ id: clip(step.id, 80), title: clip(step.title, MAX_TEXT), status: step.status })),
      }));
    },
  };
}
