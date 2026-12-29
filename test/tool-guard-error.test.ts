import assert from "node:assert/strict";
import { test } from "node:test";
import { heavy } from "./heavy.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ToolGuardError, toolGuardDenialReason } from "../src/tool-guard-error.js";
import { DispatcherRuntime } from "../src/dispatcher-runtime.js";
import { Subagents } from "../src/subagents.js";

function denial(fn: () => void, code: string) {
  assert.throws(fn, error => {
    assert.match(toolGuardDenialReason(error), new RegExp(`^${code}:`));
    return true;
  });
}

test("a parent decision fences the old tool call without reporting a permanent ownership loss", () => {
  const task = { id:"x",token:"t",status:"running",plannedRoute:{},decisions:[{state:"pending"}] };
  const worker = new DispatcherRuntime({} as never, {list:()=>[task],executionTaskAllowed:()=>true} as never);
  worker.planAllowed = () => true;
  denial(() => worker.guardTool("dispatch:x:t", "bash"), "parent_decision_pending");
  denial(() => worker.guardTool("dispatch:x:stale", "bash"), "ownership_lost");
  task.decisions[0]!.state = "applied";
  assert.doesNotThrow(() => worker.guardTool("dispatch:x:t", "bash"));
});

test("a parent update reaches the running worker; no tool runs before it was read, then the step goes on", async () => {
  const sent: string[] = [], consumed: Array<() => void> = []; let fail = false;
  const session = { steer: async (text: string, _i: unknown, _id: unknown, read: () => void) => { if (fail) throw Error("ended"); sent.push(text); consumed.push(read); } };
  const key = "dispatch:x:t", to = { channel: "dispatch", target: "x:t" };
  const make = () => {
    const task: any = { id: "x", token: "t", status: "running", parent: "p", dependency: { taskId: "o" }, plannedRoute: {}, decisions: [{ requestId: "a", text: "Do not deploy", state: "pending", revision: 1 }] };
    const harness: any = { handing: false, routedHandoffPending: () => harness.handing, sessions: new Map([[key, { session }]]) };
    const worker = new DispatcherRuntime(harness, { list: () => [task], executionTaskAllowed: () => true } as never);
    worker.planAllowed = () => true; return { task, harness, worker };
  };
  const { task, harness, worker } = make();
  const usage = () => worker.channel.turnEvent!(to, { type: "usage", model: "p/m" } as never, { sessionKey: key } as never);
  denial(() => worker.guardTool(key, "bash"), "parent_update_incoming");
  denial(() => worker.guardTool(key, "read"), "parent_update_incoming"); // parallel sibling of the same answer
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1); assert.match(sent[0]!, /Continue this step/); assert.match(sent[0]!, /Do not deploy/);
  denial(() => worker.guardTool(key, "bash"), "parent_update_incoming");
  consumed[0]!(); usage();
  assert.doesNotThrow(() => worker.guardTool(key, "bash"));
  assert.equal(task.decisions[0].state, "pending", "the strategy still applies it at its own boundary");
  // A second update is delivered again; stopping the worker always wins.
  task.decisions.push({ requestId: "b", text: "Report first", state: "pending", revision: 2 });
  denial(() => worker.guardTool(key, "bash"), "parent_update_incoming");
  await new Promise(resolve => setImmediate(resolve)); assert.equal(sent.length, 2); consumed[1]!();
  assert.doesNotThrow(() => worker.guardTool(key, "bash"));
  harness.handing = true; denial(() => worker.guardTool(key, "bash"), "parent_update_incoming"); harness.handing = false;
  task.parentStopped = true; denial(() => worker.guardTool(key, "bash"), "execution_cancelled");
  // Not delivered, never read, or a changed plan: the previous stop stays in force.
  const lost = make(); denial(() => lost.worker.guardTool(key, "bash"), "parent_update_incoming");
  await new Promise(resolve => setImmediate(resolve));
  lost.worker.channel.turnEvent!(to, { type: "usage", model: "p/m" } as never, { sessionKey: key } as never);
  denial(() => lost.worker.guardTool(key, "bash"), "parent_decision_pending");
  fail = true; const ended = make(); denial(() => ended.worker.guardTool(key, "bash"), "parent_update_incoming");
  await new Promise(resolve => setImmediate(resolve)); denial(() => ended.worker.guardTool(key, "bash"), "parent_decision_pending");
  const plan = make(); plan.task.decisions[0].followUp = { task: "later" }; denial(() => plan.worker.guardTool(key, "bash"), "parent_decision_pending");
});

test("guard throw sites classify orchestration and revoked authority", () => {
  const task = { id: "id", token: "token", status: "running", parentStopped: false };
  const worker = new DispatcherRuntime({} as never, { list: () => [task], executionTaskAllowed: () => true } as never);
  denial(() => worker.guardTool("dispatch:id:token", "plugin_loop"), "worker_orchestration_denied");
  assert.doesNotThrow(() => worker.guardTool("dispatch:id:token", "read"));
  task.parentStopped = true;
  denial(() => worker.guardTool("dispatch:id:token", "read"), "execution_cancelled");
  denial(() => worker.guardResult("parent", "id"), "execution_cancelled");
  task.parentStopped = false;
  task.status = "cancelled";
  denial(() => worker.guardTool("dispatch:id:token", "read"), "execution_cancelled");
  for (const status of ["ready", "running", "paused", "blocked", "failed"]) {
    task.status = status;
    denial(() => worker.guardResult("parent", "id"), "result_not_ready");
  }
  task.status = "failed";
  denial(() => worker.guardTool("dispatch:id:token", "read"), "ownership_lost");
  task.status = "completed";
  assert.doesNotThrow(() => worker.guardResult("parent", "id"));
  denial(() => worker.guardResult("parent", "absent"), "parent_mandate_missing");
  denial(() => worker.guardTool("dispatch:id:stale-token", "read"), "ownership_lost");
  const children = new Subagents({ opts: {} } as never, async () => {});
  const record = { sessionKey: "subagent:child", state: "running", expiresAt: Date.now() + 60_000 };
  (children as any).records.set("child", record);
  denial(() => children.guardTool(record.sessionKey, "plugin_loop"), "worker_orchestration_denied");
  record.expiresAt = 0;
  denial(() => children.guardTool(record.sessionKey, "read"), "deadline_expired");
  record.expiresAt = Date.now() + 60_000;
  record.state = "cancelled";
  denial(() => children.guardTool(record.sessionKey, "read"), "execution_cancelled");
  record.state = "completed";
  denial(() => children.guardTool(record.sessionKey, "read"), "authority_revoked");
  denial(() => children.guardTool("subagent:absent", "read"), "ownership_lost");
});

test("classification never reads arbitrary error properties or exposes messages", () => {
  const unknown = "Tool guard blocked this action; authorization could not be established.";
  const hostile = new Proxy({}, { get() { throw Error("secret"); }, getPrototypeOf() { throw Error("secret"); } });
  for (const error of [Error("secret"), "secret", null, undefined, hostile,
    { code: "review_required", message: "secret" }, Object.create(ToolGuardError.prototype)]) {
    assert.equal(toolGuardDenialReason(error), unknown);
  }
  const known = new ToolGuardError("authority_revoked", "secret");
  Object.defineProperty(known, "message", { get() { throw Error("secret"); } });
  assert.match(toolGuardDenialReason(known), /^authority_revoked:/);
  assert.doesNotMatch(toolGuardDenialReason(known), /secret|review/i);
});

test("PI tool-call guard denials stop approval and actual tool execution with sanitized reasons", heavy(), async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tool-guard-runtime-"));
  try {
    const code = `
import assert from 'node:assert/strict';
import { PiRuntime } from './src/runtime/pi.ts';
import { ToolGuardError } from './src/tool-guard-error.ts';
import { runToolCall } from '@earendil-works/pi-agent-core';
let approvals=0, executions=0, failure;
const tool={name:'plugin_probe',description:'Probe',parameters:{type:'object',properties:{}},execute:async()=>{executions++;return 'executed';}};
const runtime=new PiRuntime({cwd:process.env.TEST_DIR,sessionsDir:process.env.TEST_DIR+'/sessions',skillPaths:[],personaSections:async()=>[],pluginTools:()=>[tool],tools:['plugin_probe'],approvals:{mode:'manual',tools:[]},requestApproval:async()=>{approvals++;return true;},toolGuard:async()=>{if(failure!==undefined)throw failure;}});
const wrapped=await runtime.open('test');
try {
 const s=wrapped.session;
 const toolCall={type:'toolCall',name:'plugin_probe',id:'probe',arguments:{}};
 const call=()=>runToolCall(toolCall,{tools:[{...tool,execute:async()=>{executions++;return {content:[{type:'text',text:'executed'}]};}}],context:{messages:[]},assistantMessage:{role:'assistant',content:[toolCall]},beforeToolCall:s.agent.beforeToolCall});
 for(const code of ['routing_denied','routing_owned','routing_mandate_mismatch','fixed_read','review_required','worker_orchestration_denied','authority_revoked','result_not_ready','dispatcher_unavailable','deadline_expired','execution_cancelled','parent_decision_pending','parent_update_incoming','ownership_lost','parent_mandate_missing']) {
  failure=new ToolGuardError(code,'SECRET arbitrary internal detail');
  const result=await call();
  assert.equal(result.isError,true);
  const text=JSON.stringify(result.result);
  assert.match(text,new RegExp(code+':'));
  assert.doesNotMatch(text,/SECRET/);
  if(code!=='review_required') assert.doesNotMatch(text,/Core review|review_required/);
  assert.equal(approvals,0); assert.equal(executions,0);
 }
 for(const error of [Error('SECRET'),{code:'review_required',message:'SECRET'},'SECRET',null,new Proxy({},{get(){throw Error('SECRET')}})]) {
  failure=error;
  const result=await call();
  assert.equal(result.isError,true);
  assert.match(JSON.stringify(result.result),/authorization could not be established/);
  assert.doesNotMatch(JSON.stringify(result.result),/SECRET|review/i);
  assert.equal(approvals,0); assert.equal(executions,0);
 }
 failure=undefined;
 assert.equal((await call()).isError,false);
 assert.equal(approvals,1); assert.equal(executions,1);
} finally {await wrapped.dispose();}
const {CoordinationGuard}=await import('./src/work-routing.ts');
const current={id:'auth',source:'channel',operatorSurface:true,text:'Nochmal!'};
const assignment='Verify release 7ad1cc4, no deployment';
const guard=new CoordinationGuard();
const observed=[];
const dispatch={name:'plugin_dispatch',description:'Test dispatch',parameters:{type:'object',properties:{action:{type:'string'},task:{type:'string'},requestId:{type:'string'}}},execute:async args=>{observed.push(['execute',args.task]);return 'accepted';}};
const host=new PiRuntime({cwd:process.env.TEST_DIR,sessionsDir:process.env.TEST_DIR+'/sessions',skillPaths:[],personaSections:async()=>[],pluginTools:()=>[dispatch],tools:[dispatch.name],approvals:{mode:'off',tools:[]},
 toolGuard:async (_,tool,args)=>{guard.guard(current,tool,args,true);observed.push(['policy',args.task]);},
 finalToolGuard:(_,tool,args)=>{guard.guard(current,tool,args,true);observed.push(['final',args.task]);}});
const routed=await host.open('profiled');
try {
 const s=routed.session;
 const toolCall={type:'toolCall',name:dispatch.name,id:'one',arguments:{action:'submit',requestId:'handoff',task:assignment}};
 const result=await runToolCall(toolCall,{tools:s.agent.state.tools,context:{messages:[]},assistantMessage:{role:'assistant',content:[toolCall]},beforeToolCall:s.agent.beforeToolCall});
 assert.equal(result.isError,false,JSON.stringify(result.result).slice(0,200));
 assert.deepEqual(observed,[['policy',assignment],['final',assignment],['execute',assignment]]);
 assert.equal(current.text,'Nochmal!');
} finally {await routed.dispose();}
console.log('GUARD_DENIALS_PASSED');
`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: process.cwd(), env: { ...process.env, PI_CODING_AGENT_DIR: dir, TEST_DIR: dir }, timeout: 20000,
    });
    assert.match(stdout, /GUARD_DENIALS_PASSED/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
