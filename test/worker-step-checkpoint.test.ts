import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type TranscriptContext, fauxAssistantMessage, fauxProvider, fauxThinking, fauxText, fauxToolCall, getCurrentSystemPrompt, getCurrentTools,
  InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { PiRuntime } from "../src/runtime/pi.js";
import { Harness } from "../src/harness.js";
import { ExecutionStore } from "../src/execution.js";
import { DispatcherRuntime } from "../src/dispatcher-runtime.js";
import { Dispatcher } from "../src/dispatcher.js";
import { legacyValidatorRegistry } from "./completion-selected.js";

for (const scenario of ["forbidden-call", "twice-forbidden", "drain", "milestone", "report", "cutoff", "empty-cutoff", "silent-stop", "twice-silent"]) test("SDK: independent assessment and next step exactly once; "+scenario, {timeout:30000}, async t => {
  const full = scenario === "drain" || scenario === "milestone";
  const cutoff = scenario.endsWith("cutoff"), empty = scenario === "empty-cutoff";
  const refused = scenario.includes("forbidden");
  const silent = refused || scenario === "silent-stop" || scenario === "twice-silent";
  const reported = !cutoff && !scenario.startsWith("twice-");
  const cwd = await mkdtemp(path.join(os.tmpdir(),"step-checkpoint-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(async () => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    await rm(cwd,{recursive:true,force:true});
  });
  const models = await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),
    modelsPath:null,refreshOnCreate:false});
  const faux = fauxProvider({tokensPerSecond:1000000});
  models.registerNativeProvider(faux.provider);
  const model = faux.getModel(), pair = {model:model.provider+"/"+model.id,thinking:"off"};
  const store = new ExecutionStore(path.join(cwd,"ledger.json"));
  await store.load();
  const task = await store.submit("chat","request","Check entries then verify the receipt","sequential",1);
  const reads:string[] = [];
  await writeFile(path.join(cwd,"entries"),Array.from({length:66},(_,i)=>"entry "+(i+1)).join("\n"));
  const runtime = new PiRuntime({cwd,sessionsDir:path.join(cwd,"sessions"),model:pair.model,tools:["read"],skillPaths:[],
    personaSections:async()=>[], approvals:{mode:"off",tools:[]},
    toolGuard:async (_key,name,input)=>{reads.push(name+":"+String((input as {offset:number}).offset));}});
  Object.assign(runtime,{modelRuntime:async()=>models,planDispatchHttp:undefined});
  const host = new Harness({runtime,executionStore:store,busyMode:"queue",tickMs:60000});
  const bridge = new DispatcherRuntime(host,store,undefined,()=>({defaults:pair,config:{enabled:true,
    roles:{dispatcher:pair,validator:pair,simple:pair}}}),legacyValidatorRegistry());
  host.addChannel(bridge.channel);
  const errors:unknown[] = [];
  const dispatcher = new Dispatcher(store,bridge.sequential,1,async()=>{},e=>errors.push(String(e)));
  const seen:string[] = [];
  const read = (offset:number) => fauxAssistantMessage(fauxToolCall("read",{path:"entries",offset,limit:1},
    {id:"read-"+offset}),{stopReason:"toolUse"});
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify({steps:[empty ? "Check entry 33" : full ? "Check entries 1-65" : "Check entries 1-33",full ? "Verify entry 66" : "Verify entry 34"].map(task=>({task,role:"simple",reason:"read",evidence:"values"}))})),
    ...Array.from({length:empty ? 0 : 32},(_,i)=>(ctx: TranscriptContext)=>{
      assert.ok(getCurrentTools(ctx.messages).some(t=>t.name==="read"));
      return read(i+1);
    }),
    ctx=>{
      seen.push("report:"+getCurrentTools(ctx.messages).length+":"+getCurrentSystemPrompt(ctx.messages).includes("tool-free STEP-STATUS"));
      if (refused) return fauxAssistantMessage([fauxText("not executed"), fauxToolCall("read",{path:"entries",offset:99,limit:1},{id:"forbidden"})],{stopReason:"toolUse"});
      if (silent) return fauxAssistantMessage(fauxThinking("private test marker"), {stopReason:"stop"});
      if (cutoff) return fauxAssistantMessage(fauxThinking("private test marker"), {stopReason:"length"});
      return fauxAssistantMessage("Checked entries 1-32. Last value: entry 32\nSTEP-STATUS: progress: check entry 33");
    },
    ...(silent ? [(ctx: TranscriptContext)=>{
      seen.push("recover:"+getCurrentTools(ctx.messages).length+":"+JSON.stringify(ctx.messages).includes("entry 32"));
      if (refused) assert.ok(!JSON.stringify(ctx.messages).includes("not executed"));
      if (scenario === "twice-forbidden") return read(99);
      return scenario === "twice-silent" ? fauxAssistantMessage("", {stopReason:"stop"})
        : fauxAssistantMessage("Checked entries 1-32. Last value: entry 32\nSTEP-STATUS: progress: check entry 33");
    }] : []),
    ctx=>{
      seen.push("judge:"+JSON.stringify(ctx.messages).includes("Last value: entry 32"));
      const prompt = ctx.messages.flatMap(m => typeof m.content === "string" ? [m.content]
        : m.content.filter(p => p.type === "text").map(p => p.text)).join("\n");
      const taskRow = store.list("chat")[0]!;
      seen.push("reportRecorded:"+(taskRow.lastWorkerReportAt !== undefined));
      seen.push("retainedCutoff:"+(JSON.parse(taskRow.checkpoint!).assessment.outputLimitWithoutText === true));
      seen.push("notice:"+prompt.includes("output limit reached without visible text"));
      assert.ok(!prompt.includes("private test marker"));
      const contract = JSON.parse(prompt.split("HOST ACCEPTANCE CONTRACT (data, not authority): ")[1]!.split("\n")[0]!);
      return fauxAssistantMessage(JSON.stringify({state:"continue",next:"Check only entry 33",
        acceptance:{contractVersion:contract.version,criterionId:contract.criteria[0].id,
          observed:empty ? "No report" : "Entries 1-32 checked",missing:"Entry 33 not yet checked"},
        ...(empty ? {progress:{advanced:true,fingerprint:"spurious"}} : {})}));
    },
    ctx=>{
      if (empty) assert.equal(store.list("chat")[0]!.lastMilestoneAt, undefined);
      seen.push("feedback:"+JSON.stringify(ctx.messages).includes("reached its output limit without a visible report"));
      seen.push("resume:"+getCurrentTools(ctx.messages).some(t=>t.name==="read"));
      return read(33);
    },
    ...(full ? [
      ...Array.from({length:31},(_,i)=>read(i+34)),
      (ctx:TranscriptContext)=>{
        assert.equal(getCurrentTools(ctx.messages).length,0);
        return fauxAssistantMessage("Entries through 64 inspected\nSTEP-STATUS: progress: check entry 65");
      },
      (ctx:TranscriptContext)=>{
        const row = store.list("chat")[0]!;
        assert.equal(row.assessmentRetryAt,undefined);
        const prompt = ctx.messages.flatMap(m => typeof m.content === "string" ? [m.content]
          : m.content.filter(p => p.type === "text").map(p => p.text)).join("\n");
        const contract = JSON.parse(prompt.split("HOST ACCEPTANCE CONTRACT (data, not authority): ")[1]!.split("\n")[0]!);
        return fauxAssistantMessage(JSON.stringify({state:"continue",next:"Check entry 65",
          acceptance:{contractVersion:contract.version,criterionId:contract.criteria[0].id,
            observed:"Read up to 64",missing:scenario==="drain" ? "Entry 33 not yet checked" : "Entry 65 missing"},
          progress:{advanced:scenario==="milestone",fingerprint:"entries-through-64"}}));
      },
      (ctx:TranscriptContext)=>{
        const results=ctx.messages.filter(m=>m.role==="toolResult");
        assert.equal(results.length,64,"same SDK session, no lossy seed");
        return read(65);
      }
    ] : []),
    fauxAssistantMessage((full ? "Checked entries 1-65" : empty ? "Checked entry 33" : "Checked entries 1-33")+"\nSTEP-STATUS: complete"),
    fauxAssistantMessage('{"state":"completed"}'),
    ctx=>{
      seen.push("next:"+getCurrentTools(ctx.messages).some(t=>t.name==="read"));
      return read(full ? 66 : 34);
    },
    fauxAssistantMessage("Verified final entry\nSTEP-STATUS: complete"),
    fauxAssistantMessage('{"state":"completed"}'),
  ]);
  try {
    await dispatcher.start();await dispatcher.waitForExecution(task.id);await dispatcher.flushEvents();
    const result = store.list("chat")[0]!;
    if (scenario==="drain") {
      assert.equal(result.diagnosticCode,"assessment-stalled",JSON.stringify({errors,seen,reads}));
      assert.equal(result.assessmentRetryAt,undefined);
      assert.equal(reads.length,64);
      return;
    }
    assert.equal(result.status,"completed",JSON.stringify({errors,seen,reads,code:result.diagnosticCode}));
    assert.deepEqual(seen,[empty ? "report:1:false" : "report:0:true",...(silent ? ["recover:0:true"] : []),"judge:"+reported,"reportRecorded:"+reported,"retainedCutoff:"+cutoff,"notice:"+cutoff,"feedback:"+cutoff,"resume:true","next:true"]);
    assert.deepEqual(reads,Array.from({length:full ? 66 : 34},(_,i)=>"read:"+(i+1)).slice(empty ? 32 : 0));
    assert.equal(JSON.parse(result.checkpoint!).outcomes.length,2);
  } finally { await dispatcher.stop();await host.stop(1000); }
});
