import { test } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "../src/harness.js";
import { taskLifecyclePlugin } from "../src/task-lifecycle-plugin.js";
import { taskLifecycleAuthorizer } from "../src/task-lifecycle-review.js";
import { FakeRuntime } from "./fakes.js";
import type { PromptOptions } from "../src/types.js";

test("tool evidence from an earlier real turn reaches the plan supervisor with isolation", async () => {
  const task = { id: "order", generation: 1, revision: 1, operatorStatus: "open", original: "verify", sources: [{ id: "source" }], technical: { state: "open" } };
  const other = { ...task, id: "other" };
  const store = { sessionTaskIds: () => new Set(["order"]), list: () => [], tasks: () => [task, other],
    taskIsOpen: (ref: { id: string; generation: number }) => ref.id === task.id && ref.generation === task.generation && task.operatorStatus === "open",
    coreTask: (id: string) => id === task.id ? task : other };
  const runtime = new FakeRuntime(() => "done");
  const h: any = new Harness({ runtime, executionStore: store as any, completionCheck: async () => ({ state: "completed" }), tickMs: 60000 });
  h.onStateChange = async () => {};
  const session = h.state("session");
  const ref = { id: "order", generation: 1 };
  let tool: any, observed: any, reviews = 0;
  const authorize = taskLifecycleAuthorizer(() => session.current, () => false, async prompt => {
    reviews++;
    observed = JSON.parse(prompt.slice(prompt.indexOf("\nDATA: ") + 7)).proposal.observed;
    return '{"allowed":true}';
  });
  await taskLifecyclePlugin(h, authorize).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  h.proposeTaskPlan = () => {};
  let count = 0;
  const open = runtime.open.bind(runtime);
  runtime.open = async (...args) => {
    const s = await open(...args), prompt = s.prompt.bind(s);
    s.prompt = async (text: string, options: PromptOptions = {}) => {
      if (++count === 1) options.onEvent?.({ type: "tool", phase: "end", name: "read", detail: "earlier verified evidence" });
      else await tool.execute({ action: "propose-plan", id: "order", plan: [] }, { sessionKey: "session" });
      return prompt(text, options);
    };
    return s;
  };
  try {
    const first = { sessionKey: "session", source: "cron", text: "first", taskRef: ref };
    session.current = first;
    await h.runTurn(session, first);
    const second = { sessionKey: "session", source: "cron", text: "second", taskRef: { ...ref } };
    session.current = second;
    await h.runTurn(session, second);
    assert.equal(count, 2);
    assert.deepEqual(observed.tools, [{ name: "read", error: false, result: "earlier verified evidence" }]);
    // Another visible task must never receive this task's evidence in a supervisor prompt.
    session.tasks = [{ taskRef: { id: "other", generation: 1 } }, { taskRef: ref }];
    const calls = reviews;
    await assert.rejects(tool.execute({ action: "propose-plan", id: "other", plan: [] }, { sessionKey: "session" }), /current open order/);
    session.current = { ...second, taskRef: { id: "order", generation: 0 } };
    await assert.rejects(tool.execute({ action: "propose-plan", id: "order", plan: [] }, { sessionKey: "session" }), /current open order/);
    session.current = { ...second, taskRef: undefined };
    await assert.rejects(tool.execute({ action: "propose-plan", id: "other", plan: [] }, { sessionKey: "session" }), /current open order/);
    session.current = second;
    task.operatorStatus = "done";
    await assert.rejects(tool.execute({ action: "propose-plan", id: "order", plan: [] }, { sessionKey: "session" }), /current open order|Exact stored task/);
    assert.equal(reviews, calls, "invalid proposals never invoke the supervisor");
    task.operatorStatus = "open"; task.generation = 2;
    session.current = { ...second, taskRef: { id: "order", generation: 2 } };
    await tool.execute({ action: "propose-plan", id: "order", plan: [] }, { sessionKey: "session" });
    assert.deepEqual(observed.tools, []);
  } finally { await h.stop(0); }
});
