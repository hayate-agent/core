import { test } from "node:test";
import assert from "node:assert/strict";
import { taskLifecyclePlugin } from "../src/task-lifecycle-plugin.js";
import { taskLifecycleAuthorizer } from "../src/task-lifecycle-review.js";
import { validatePlan } from "../src/task-lifecycle.js";

test("current open order remains visible during a generated continuation without queued session tasks", async () => {
  const task = { id: "order", generation: 1, revision: 1, operatorStatus: "open", original: "Fix it", sources: [{ id: "source" }], technical: { state: "open" } };
  const input = { source: "cron", text: "continue", taskRef: { id: "order", generation: 1 } };
  const session = { current: input, tasks: [] };
  const store = { sessionTaskIds: () => new Set(["order"]), tasks: () => [task], taskIsOpen: (ref: any) => ref.id === "order" && ref.generation === 1, coreTask: () => task };
  let staged: unknown;
  const harness: any = { opts: { executionStore: store }, sessions: new Map([["session", session]]), taskPlanEvidence: () => ({}), proposeTaskPlan: (_: string, plan: unknown) => { staged = plan; } };
  let tool: any;
  await taskLifecyclePlugin(harness, async () => true).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  const plan = [{ id: "fix", title: "Fix it", kind: "work", status: "running", sourceId: "source" }];
  const result = await tool.execute({ action: "propose-plan", id: "order", plan }, { sessionKey: "session" });
  assert.match(result, /vorgemerkt/);
  assert.deepEqual(staged, plan);
  input.taskRef.generation = 2;
  await assert.rejects(tool.execute({ action: "propose-plan", id: "order", plan }, { sessionKey: "session" }), /Exact stored task required/);
});

test("legacy boolean denial is not attributed to the supervisor", async () => {
  const task = { id: "order", generation: 1, revision: 1, operatorStatus: "open" };
  const input = { source: "cron", text: "continue", taskRef: { id: "order", generation: 1 } };
  const store = { sessionTaskIds: () => new Set(["order"]), tasks: () => [task], taskIsOpen: () => true, coreTask: () => task };
  const harness: any = { opts: { executionStore: store }, sessions: new Map([["session", { current: input }]]), taskPlanEvidence: () => ({}) };
  let tool: any;
  await taskLifecyclePlugin(harness, async () => false).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  await assert.rejects(tool.execute({ action: "propose-plan", id: "order", plan: [] }, { sessionKey: "session" }), /authorization denied without a diagnostic \(local or legacy authorizer\)/);
});

test("a delayed verdict cannot stage or misclassify a plan after task revision or input changes", async () => {
  for (const change of ["revision", "input"] as const) for (const allowed of [true, false]) {
    const task = { id: "order", generation: 1, revision: 1, operatorStatus: "open", original: "Fix it", sources: [{ id: "source" }], technical: { state: "open" } };
    const input = { source: "cron", text: "continue", taskRef: { id: "order", generation: 1 } };
    const session = { current: input, tasks: [] };
    let currentTask = task;
    const store = { sessionTaskIds: () => new Set(["order"]), tasks: () => [task], taskIsOpen: () => true, coreTask: () => currentTask };
    let staged = 0;
    const harness: any = { opts: { executionStore: store }, sessions: new Map([["session", session]]), taskPlanEvidence: () => ({}), proposeTaskPlan: () => { staged++; } };
    let approve!: (value: boolean) => void;
    let tool: any;
    await taskLifecyclePlugin(harness, () => new Promise<boolean>(resolve => { approve = resolve; })).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
    const plan = [{ id: "fix", title: "Fix it", kind: "work", status: "running", sourceId: "source" }];
    const pending = tool.execute({ action: "propose-plan", id: "order", plan }, { sessionKey: "session" });
    if (change === "revision") currentTask = { ...task, revision: 2 };
    else session.current = { ...input, text: "new input" };
    approve(allowed);
    await assert.rejects(pending, /Task or input changed during authorization/);
    assert.equal(staged, 0, change);
  }
});

test("deferred supervisor verdict distinguishes stale input from rejection through plugin", async () => {
  for (const change of ["none", "identity", "text"] as const) for (const allowed of [true, false]) {
    const task = { id: "order", generation: 1, revision: 1, operatorStatus: "open", original: "Fix it", sources: [{ id: "source" }], technical: { state: "open" } };
    const input = { source: "cron", text: "continue", taskRef: { id: "order", generation: 1 } };
    const session = { current: input, tasks: [] };
    const store = { sessionTaskIds: () => new Set(["order"]), tasks: () => [task], taskIsOpen: () => true, coreTask: () => task };
    let staged = 0;
    const harness: any = { opts: { executionStore: store }, sessions: new Map([["session", session]]), taskPlanEvidence: () => ({}), proposeTaskPlan: () => { staged++; } };
    let resolveReview!: (answer: string) => void;
    let tool: any;
    await taskLifecyclePlugin(harness, taskLifecycleAuthorizer(
      key => harness.sessions.get(key)?.current,
      () => false,
      () => new Promise(resolve => { resolveReview = resolve; }),
    )).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
    const plan = [{ id: "fix", title: "Fix it", kind: "work", status: "running", sourceId: "source" }];
    const pending = tool.execute({ action: "propose-plan", id: "order", plan }, { sessionKey: "session" });
    if (change === "identity") session.current = { ...input };
    if (change === "text") input.text = "changed";
    resolveReview(JSON.stringify({ allowed }));
    if (change !== "none") await assert.rejects(pending, /Task or input changed during authorization/);
    else if (!allowed) await assert.rejects(pending, /Proposal not supported/);
    else assert.match(await pending, /vorgemerkt/);
    assert.equal(staged, change === "none" && allowed ? 1 : 0);
  }
});

test("plan proposal passes through supervisor and distinguishes rejection from review failures", async () => {
  const task = { id: "order", generation: 1, revision: 1, operatorStatus: "open", original: "Fix the dashboard", sources: [{ id: "source" }], technical: { state: "open" } };
  const input = { source: "cron", text: "continue", taskRef: { id: "order", generation: 1 } };
  const session = { current: input, tasks: [] };
  const store = { sessionTaskIds: () => new Set(["order"]), tasks: () => [task], taskIsOpen: () => true, coreTask: () => task };
  const staged: unknown[] = [];
  const harness: any = { opts: { executionStore: store }, sessions: new Map([["session", session]]), taskPlanEvidence: () => ({ tools: [] }), proposeTaskPlan: (_: string, plan: any) => { validatePlan(task as any, plan); staged.push(plan); } };
  let response = '{"allowed":true}';
  let prompt = "";
  let tool: any;
  const authorize = taskLifecycleAuthorizer(() => session.current, () => false, async text => {
    prompt = text;
    if (response === "unavailable") throw Error("offline");
    return response;
  });
  await taskLifecyclePlugin(harness, authorize).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  const plan = [
    { id: "diagnose", title: "Ursache der leeren Dashboard-Ansicht anhand der Laufzeitbefunde eingrenzen", kind: "source-research", status: "done", sourceId: "source", outcome: "Open UI-Block ist konversationsgebunden; statische Momentaufnahme veröffentlicht, Darstellung beim Nutzer nicht bestätigt." },
    { id: "resolve", title: "Dashboard in der tatsächlichen Sitzung wieder sichtbar machen und überprüfen", kind: "work", status: "running", sourceId: "source" },
  ];
  const args = { action: "propose-plan", id: "order", plan };
  await tool.execute(args, { sessionKey: "session" });
  assert.deepEqual(staged, [plan]);
  const data = JSON.parse(prompt.slice(prompt.indexOf("\nDATA: ") + 7));
  assert.deepEqual(data.proposal.plan, plan);
  response = '```json\n{"allowed":true}\n```';
  await tool.execute(args, { sessionKey: "session" });
  assert.deepEqual(staged, [plan, plan]);
  response = '```json\n{"allowed":false}\n```';
  await assert.rejects(tool.execute(args, { sessionKey: "session" }), /supervisor provided no reason/);
  response = '{"allowed":false}';
  await assert.rejects(tool.execute(args, { sessionKey: "session" }), /supervisor provided no reason/);
  response = JSON.stringify({ allowed: false, reason: " \n\u200b " });
  await assert.rejects(tool.execute(args, { sessionKey: "session" }), /supervisor provided no reason/);
  response = JSON.stringify({ allowed: false, reason: "Outcome for diagnose lacks evidence" });
  await assert.rejects(tool.execute(args, { sessionKey: "session" }), /supervisor reason \(untrusted\): Outcome for diagnose lacks evidence/);
  response = "unavailable";
  await assert.rejects(tool.execute(args, { sessionKey: "session" }), /supervisor unavailable/);
  response = "not json";
  await assert.rejects(tool.execute(args, { sessionKey: "session" }), /supervisor returned invalid JSON/);
  response = '{"allowed":true}';
  await assert.rejects(tool.execute({ ...args, plan: [{ ...plan[0], outcome: undefined }] }, { sessionKey: "session" }), /missing outcome\/source/);
  await assert.rejects(tool.execute({ ...args, plan: [{ ...plan[1], sourceId: "foreign" }] }, { sessionKey: "session" }), /missing outcome\/source/);
  assert.equal(staged.length, 2);
});
