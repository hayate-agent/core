import test from "node:test";
import assert from "node:assert/strict";
import { PiSession, RECOVERY_INLINE_RUN_START_HANDLERS, gateRecoveryRunStartHandlers } from "../src/runtime/pi.js";

type Ext = { path: string; handlers: Map<string, ((...args: any[]) => any)[]> };
const ext = (path: string, counts: Record<string, number>): Ext =>
  ({ path, handlers: new Map(Object.entries(counts).map(([event, n]) => [event, Array.from({ length: n }, () => () => undefined)])) });
const session = (extensions: Ext[] | (() => never), state: { streaming?: boolean; compacting?: boolean } = {}) =>
  new PiSession({
    isStreaming: !!state.streaming, isCompacting: !!state.compacting,
    resourceLoader: { getExtensions: () => ({ extensions: typeof extensions === "function" ? extensions() : extensions }) },
  } as never, {} as never, {});
const inventory = () => [
  ext("<inline:1>", { before_agent_start: 1, turn_start: 1, tool_call: 1, session_start: 1 }),
  ext("<inline:hayate-agent-plugin-tools>", {}),
  ext("<inline:hayate-agent-turn>", { before_agent_start: 2, turn_end: 2, context: 1, tool_result: 1, agent_settled: 1, tool_call: 1 }),
  ext("<inline:hayate-agent-approvals>", { tool_call: 1, tool_result: 1 }),
];

test("recovery hook boundary: exact inspected inline inventory is proven", () => {
  assert.equal(session(inventory()).recoveryHookBoundaryProven(), true);
  // Inline MCP disabled: fewer handlers remain within the inspected bound.
  assert.equal(session(inventory().slice(1)).recoveryHookBoundaryProven(), true);
});

test("recovery hook boundary: any uninspected run-start handler is unproven", () => {
  const cases: Array<[string, (list: Ext[]) => Ext[]]> = [
    ["extra inline before_agent_start", list => { list[2].handlers.set("before_agent_start", [() => 1, () => 2, () => 3]); return list; }],
    ["inline input handler", list => { list[2].handlers.set("input", [() => 1]); return list; }],
    ["inline agent_start on tools", list => { list[1].handlers.set("agent_start", [() => 1]); return list; }],
    ["unknown inline factory", list => [...list, ext("<inline:2>", { turn_start: 1 })]],
    ["disk extension", list => [...list, ext("/home/x/.pi/agent/extensions/hook.ts", { before_agent_start: 1 })]],
    ["prototype key path", list => [...list, ext("constructor", { input: 1 })]],
  ];
  for (const [name, mutate] of cases) assert.equal(session(mutate(inventory())).recoveryHookBoundaryProven(), false, name);
  // A disk extension without run-start handlers does not re-run on continuation.
  assert.equal(session([...inventory(), ext("/x/ext.ts", { tool_call: 1, agent_end: 1 })]).recoveryHookBoundaryProven(), true);
});

test("gated handlers run normally, skip continuation, and newly added hooks fail closed", () => {
  let calls = 0;
  const slot: { recoveryContinuation?: { reuseRunContext: boolean } } = {};
  const disk = ext("constructor", { input: 1, before_agent_start: 1, agent_start: 1, turn_start: 1 });
  disk.handlers.set("input", [() => { calls++; }]);
  const inline = ext("<inline:unknown>", { input: 1 });
  const inlineHandler = inline.handlers.get("input")![0];
  const result = { extensions: [...inventory(), disk] };
  assert.equal(session(result.extensions).recoveryHookBoundaryProven(), false);
  gateRecoveryRunStartHandlers(result, slot);
  const wrapped = disk.handlers.get("input")![0];
  gateRecoveryRunStartHandlers(result, slot);
  assert.equal(disk.handlers.get("input")![0], wrapped);
  wrapped(); assert.equal(calls, 1);
  slot.recoveryContinuation = { reuseRunContext: false };
  wrapped(); assert.equal(calls, 1);
  assert.equal(session(result.extensions).recoveryHookBoundaryProven(), true);
  gateRecoveryRunStartHandlers({ extensions: [inline] }, slot);
  assert.equal(inline.handlers.get("input")![0], inlineHandler);
  assert.equal(session([...result.extensions, inline]).recoveryHookBoundaryProven(), false);
  const reloaded = { extensions: [...inventory(), ext("/reloaded.ts", { turn_start: 1 })] };
  assert.equal(session(reloaded.extensions).recoveryHookBoundaryProven(), false);
  gateRecoveryRunStartHandlers(reloaded, slot);
  assert.equal(session(reloaded.extensions).recoveryHookBoundaryProven(), true);
  disk.handlers.get("input")!.push(() => {});
  assert.equal(session(result.extensions).recoveryHookBoundaryProven(), false);
});

test("recovery hook boundary: active or uninspectable sessions are unproven", () => {
  assert.equal(session(inventory(), { streaming: true }).recoveryHookBoundaryProven(), false);
  assert.equal(session(inventory(), { compacting: true }).recoveryHookBoundaryProven(), false);
  assert.equal(session(() => { throw Error("loader"); }).recoveryHookBoundaryProven(), false);
  assert.deepEqual(Object.keys(RECOVERY_INLINE_RUN_START_HANDLERS).sort(), ["<inline:1>", "<inline:hayate-agent-turn>"]);
});
