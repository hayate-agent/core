import { test } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "../src/harness.js";
import { FakeRuntime } from "./fakes.js";

test("plan evidence spans turns but isolates sessions, tasks and generations", () => {
  const outcomes = [{ id: "old", dependency: { taskRef: { id: "task-a", generation: 1 } } },
    { id: "new", dependency: { taskRef: { id: "task-a", generation: 2 } } },
    { id: "other", dependency: { taskRef: { id: "task-b", generation: 1 } } }];
  const h: any = new Harness({ runtime: new FakeRuntime(), executionStore: { list: () => outcomes } as any });
  const a = { id: "task-a", generation: 1 };
  const input = { taskRef: a };
  h.sessions.set("s", { current: input });
  h.taskToolEvidence.add("s", a, { name: "read", error: false, result: "verified" });
  assert.equal(h.taskPlanEvidence("s").tools[0].result, "verified");
  h.sessions.set("s", { current: { taskRef: { ...a } } });
  assert.equal(h.taskPlanEvidence("s").tools[0].result, "verified");
  assert.deepEqual(h.taskPlanEvidence("s").outcomes.map((item: any) => item.id), ["old"]);
  h.sessions.set("s", { current: { taskRef: { id: "task-b", generation: 1 } } });
  assert.deepEqual(h.taskPlanEvidence("s").tools, []);
  h.sessions.set("s", { current: { taskRef: { id: "task-a", generation: 2 } } });
  assert.deepEqual(h.taskPlanEvidence("s").tools, []);
  h.sessions.set("other", { current: { taskRef: a } });
  assert.deepEqual(h.taskPlanEvidence("other").tools, []);
});
