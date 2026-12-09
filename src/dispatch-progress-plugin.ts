import type { Dispatcher } from "./dispatcher.js";
import { ownsWorkerSession } from "./execution.js";
import type { PluginModule } from "./plugins.js";

/** An explicit worker-authored message, never raw model deltas or tool output. */
export function dispatchProgressPlugin(get: () => Dispatcher | undefined): PluginModule {
  return { apiVersion: 1, activate(api) {
    api.registerTool({ name: "plugin_dispatch_progress",
      description: "Dispatcher worker only: post a concrete finding, partial result or materially changed wait to the owning Workspace chat. For a changed wait, say what is pending and what happens next. Do not send acknowledgements, routine checks, timer updates, generic activity or private data. This does not complete the task.",
      parameters: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 2000 } }, required: ["text"], additionalProperties: false },
      async execute({ text }, context) {
        const dispatcher = get();
        if (!dispatcher || typeof text !== "string") throw Error("Dispatcher progress unavailable or invalid");
        context.signal?.throwIfAborted();
        const task = dispatcher.store.findExecution(task => ownsWorkerSession(task, context.sessionKey));
        if (!task?.token) throw Error("Dispatcher progress requires a current worker claim");
        const recorded = await dispatcher.store.workerProgress(task.id, task.token, text);
        void dispatcher.flushEvents().catch(error => console.error("Dispatcher progress delivery deferred:", error));
        return recorded ? "Progress recorded for delivery to the owning Workspace chat." : "This progress was already recorded.";
      },
    });
  } };
}
