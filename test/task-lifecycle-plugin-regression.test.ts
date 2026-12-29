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

test("scheduled plan shares exact repeated inputs; the reviewer and staged plan receive identical defaults", async () => {
  const original = "Überprüfen. ".repeat(2600);
  const task = { id: "night", generation: 1, revision: 1, operatorStatus: "open", original,
    sources: [{ id: "schedule", text: original }] };
  const input = { source: "cron", text: original, taskRef: { id: task.id, generation: 1 } };
  const session = { current: input };
  const store = { sessionTaskIds: () => new Set([task.id]), tasks: () => [task], taskIsOpen: () => true, coreTask: () => task };
  let staged: unknown, reviewed: any;
  const harness: any = { opts: { executionStore: store }, sessions: new Map([["night", session]]),
    taskPlanEvidence: () => ({ tools: [{ name: "read", result: "check" }] }),
    proposeTaskPlan: (_: string, plan: any) => { validatePlan(task as any, plan); staged = plan; } };
  let tool: any;
  const authorize = taskLifecycleAuthorizer(() => input, () => false, async prompt => {
    const payload = prompt.split("\nDATA: ")[1];
    assert.ok(Buffer.byteLength(payload) <= 48000);
    reviewed = JSON.parse(payload);
    return '{"allowed":true}';
  });
  await taskLifecyclePlugin(harness, authorize).activate({ registerCommand() {}, registerTool(t: unknown) { tool=t; } } as any);
  const todo = { id: "check", title: "Check status", status: "running" };
  const propose = () => tool.execute({ action:"propose-plan", plan:[todo] }, { sessionKey:"night" });
  await propose();
  assert.equal(reviewed.input.textRef, "proposal.task.original");
  assert.equal(reviewed.proposal.task.original, original);
  assert.deepEqual(reviewed.proposal.task.sources, [{ id:"schedule", textRef:"proposal.task.original" }]);
  assert.equal(reviewed.proposal.observed.tools[0].result, "check");
  assert.deepEqual(reviewed.proposal.plan, [{ ...todo, kind:"work", sourceId:"schedule" }]);
  assert.deepEqual(staged, reviewed.proposal.plan);
  assert.equal(task.sources[0].text, original);
  staged = undefined;
  task.sources.push({id:"later", text:"No writes"});
  await assert.rejects(propose(), /multiple sources.*sourceId/);
  assert.equal(staged, undefined);
  Object.assign(task, { plan:[{ ...todo, kind:"verification", sourceId:"later" }] });
  input.text = "Follow up";
  await propose();
  assert.equal(reviewed.input.text, "Follow up");
  assert.equal(reviewed.proposal.task.sources[1].text, "No writes");
  assert.deepEqual(staged, [{ ...todo, kind:"verification", sourceId:"later" }]);
  staged = undefined;
  input.text = original + " A distinct instruction";
  await assert.rejects(propose(), /48000/);
  assert.equal(staged, undefined);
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
  await assert.rejects(tool.execute({ ...args, plan: [{ ...plan[0], outcome: undefined }] }, { sessionKey: "session" }), /todo "diagnose" is done but has no outcome/);
  await assert.rejects(tool.execute({ ...args, plan: [{ ...plan[1], sourceId: "foreign" }] }, { sessionKey: "session" }), /sourceId "foreign", which is not a source of this order/);
  assert.equal(staged.length, 2);
});

test("automatic continuation closes an order only through the independent completion check (Option 1)", async () => {
  const task = { id: "order", generation: 1, revision: 4, operatorStatus: "open", original: "Merge and deploy it", sources: [{ id: "source" }], technical: { state: "open" } };
  const input = { source: "cron", text: "continue", taskRef: { id: "order", generation: 1 } };
  const store = { sessionTaskIds: () => new Set(["order"]), tasks: () => [task], taskIsOpen: () => true, coreTask: () => task,
    laterOperatorInput: (key: string, ref: { id: string }) => key === "session" && ref.id === "order" ? [{ at: 2, text: "Only merge it, no deploy" }] : [] };
  const closed: unknown[] = [];
  const harness: any = { opts: { executionStore: store }, sessions: new Map([["session", { current: input }]]), taskPlanEvidence: () => ({}),
    agentEvidenceClose: async (key: string, id: string, revision: number, evidence: string) => { closed.push([key, id, revision, evidence]); return `Closed ${id}`; },
    operatorTaskDecision: async () => { throw Error("operator path must not be used"); } };
  const seen: unknown[] = [];
  let verdict: any = true;
  let tool: any;
  await taskLifecyclePlugin(harness, async () => true, () => false, async (_key, proposal) => { seen.push(proposal); return verdict; })
    .activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  // reopen/clarify stay operator-only
  await assert.rejects(tool.execute({ action: "reopen", id: "order" }, { sessionKey: "session" }), /Actual operator input required/);
  await assert.rejects(tool.execute({ action: "clarify", id: "order" }, { sessionKey: "session" }), /Actual operator input required/);
  // close without evidence is refused before any check
  await assert.rejects(tool.execute({ action: "close", id: "order" }, { sessionKey: "session" }), /requires `evidence`/);
  assert.equal(seen.length, 0);
  // not confirmed: stays open
  verdict = { allowed: false, reason: "deploy not verified" };
  await assert.rejects(tool.execute({ action: "close", id: "order", evidence: "PR merged" }, { sessionKey: "session" }), /did not confirm closure: deploy not verified/);
  assert.equal(closed.length, 0);
  // confirmed: host closes with the exact assessed revision
  verdict = true;
  assert.match(await tool.execute({ action: "close", id: "order", evidence: "PR #1 merged, release active" }, { sessionKey: "session" }), /Closed order/);
  assert.deepEqual(closed, [["session", "order", 4, "PR #1 merged, release active"]]);
  assert.equal((seen.at(-1) as any).order.original, "Merge and deploy it");
  assert.deepEqual((seen.at(-1) as any).order.laterOperatorMessagesSameConversation, [{ at: 2, text: "Only merge it, no deploy" }], "a later correction reaches the checker");
});

test("without a completion checker an automatic continuation still cannot close", async () => {
  const task = { id: "order", generation: 1, revision: 1, operatorStatus: "open" };
  const input = { source: "cron", text: "continue", taskRef: { id: "order", generation: 1 } };
  const store = { sessionTaskIds: () => new Set(["order"]), tasks: () => [task], taskIsOpen: () => true, coreTask: () => task };
  const harness: any = { opts: { executionStore: store }, sessions: new Map([["session", { current: input }]]), taskPlanEvidence: () => ({}) };
  let tool: any;
  await taskLifecyclePlugin(harness, async () => true).activate({ registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
  await assert.rejects(tool.execute({ action: "close", id: "order", evidence: "done" }, { sessionKey: "session" }), /Actual operator input required/);
});
