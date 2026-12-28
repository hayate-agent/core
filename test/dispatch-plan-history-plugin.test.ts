import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchPlanHistoryPlugin } from "../src/dispatch-plan-history-plugin.js";
import type { PluginAPI, PluginTool } from "../src/plugins.js";
import type { Dispatcher } from "../src/dispatcher.js";

test("history retrieval is bounded and scoped to parent or exact currently owned worker", async () => {
  let tool!: PluginTool; const head = "a".repeat(64), calls: string[] = [];
  const record = { reference: { head, completed: 5, segments: 1 }, steps: [{ outcome: { result: "x".repeat(9000) } }] };
  const task = { id: "owner", parent: "parent", status: "running", token: "current", parentStopped: false };
  const dispatcher = { store: { historySummary:()=>undefined, findExecution: (match: (row: typeof task) => boolean) => match(task) ? task : undefined, readPlanHistory: async (parent: string, id: string, digest: string) => { calls.push(`${parent}:${id}:${digest}`); return record; } } } as unknown as Dispatcher;
  await dispatchPlanHistoryPlugin(() => dispatcher).activate({ registerTool: value => { tool = value; } } as PluginAPI);
  for (const sessionKey of ["parent", "dispatch:owner:current"]) {
    const empty=JSON.parse(await tool.execute({id:'owner'},{sessionKey}) as string);
    assert.equal(empty.head,null);assert.equal(empty.archived,0);assert.deepEqual(empty.prerequisites,[]);assert.match(empty.note,/Do not retry/);
    const reply = JSON.parse(await tool.execute({ id: "owner", head }, { sessionKey }) as string);
    assert.equal(reply.text.length, 8000); assert.equal(reply.nextCharOffset, 8000); assert.equal(reply.executionId, "owner");
  }
  await assert.rejects(tool.execute({id:'owner'},{sessionKey:'dispatch:owner:current'}),/unchanged/);
  await assert.rejects(tool.execute({id:'owner'},{sessionKey:'foreign'}),/ownership/);
  for (const sessionKey of ["foreign", "dispatch:other:current", "dispatch:owner:stale", "subagent:owner:current"]) await assert.rejects(tool.execute({ id: "owner", head }, { sessionKey }));
  await assert.rejects(tool.execute({ id: "owner", charOffset: 843 }, { sessionKey: "dispatch:owner:current" }), /supplied head or a direct graph prerequisite/);
  await assert.rejects(tool.execute({ id: "owner", head, prerequisite: "other" }, { sessionKey: "parent" }), /supplied head/);
  task.parentStopped = true; await assert.rejects(tool.execute({ id: "owner", head }, { sessionKey: "dispatch:owner:current" }));
  await assert.rejects(tool.execute({ id: "owner", head: "../escape" }, { sessionKey: "parent" }));
  await assert.rejects(tool.execute({ id: "owner", head, charOffset: -1 }, { sessionKey: "parent" }));
  assert.equal(calls.length, 2, "unauthorized or malformed reads never reach the archive");
});

test("an unfinished prerequisite is reported as pending, not as a failed call", async () => {
  let tool!: PluginTool;
  const rows = [
    { id: "join", parent: "parent", status: "ready", graph: { group: "join", index: 2, after: ["open", "done", "gone"] } },
    { id: "open", parent: "parent", status: "running", graph: { group: "join", index: 0, after: [] } },
    { id: "done", parent: "parent", status: "completed", result: "report", graph: { group: "join", index: 1, after: [] } },
    { id: "foreign", parent: "parent", status: "completed", result: "secret", graph: { group: "other", index: 0, after: [] } },
  ];
  const dispatcher = { store: { historySummary: () => undefined, findExecution: (match: (row: any) => boolean, parent?: string) => rows.find(row => (!parent || row.parent === parent) && match(row)) } } as unknown as Dispatcher;
  await dispatchPlanHistoryPlugin(() => dispatcher).activate({ registerTool: value => { tool = value; } } as PluginAPI);
  const read = async (input: object) => JSON.parse(await tool.execute({ id: "join", ...input }, { sessionKey: "parent" }) as string);
  assert.deepEqual((await read({})).prerequisiteStatus, { open: "running", done: "completed", gone: "missing" });
  const open = await read({ prerequisite: "open" });
  assert.equal(open.status, "running"); assert.equal(open.reportAvailable, false); assert.match(open.note, /not a failure/);
  assert.equal((await read({ prerequisite: "done" })).untrustedEvidence, "report");
  await assert.rejects(read({ prerequisite: "gone" }), /unavailable/);
  await assert.rejects(read({ prerequisite: "foreign" }), /Invalid graph reference/);
});
