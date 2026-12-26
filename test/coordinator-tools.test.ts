import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools,
  InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { PiRuntime } from "../src/runtime/pi.js";

for (const local of [false, true]) test("coordinator sees only routing tools; ordinary Main recovers its catalog, local="+local, async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(),"coordinator-tools-"));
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
  let coordinating = false, jobs = true;
  const plugins = ["plugin_work","plugin_dispatch","plugin_dispatch_recovery","plugin_tasks","plugin_task_continuation","plugin_dispatch_decisions","plugin_dispatch_plan_history",
    "plugin_skill_search","plugin_operator_rules","plugin_background_job"];
  const runtime = new PiRuntime({
    cwd, sessionsDir:path.join(cwd,"sessions"), model:pair.model, tools:["read", ...plugins], skillPaths:[],
    personaSections:async()=>[], approvals:{mode:"off",tools:[]}, coordinating:()=>coordinating, offersBackgroundJobs:()=>jobs,
    contextBudgets:()=>({ localModels:local ? [pair.model] : [] }),
    skillContext:async()=>"search-instruction-marker",
    pluginTools:()=>plugins.map(name=>({name,description:name,parameters:{type:"object",properties:{}},execute:async()=>"ok"})),
  });
  Object.assign(runtime,{modelRuntime:async()=>models});
  const session = await runtime.open("chat");
  try {
    for (const [active, allowed] of [[false,true], [false,false], [false,true], [true,true], [false,true]] as const) {
      coordinating = active;
      jobs = allowed;
      faux.setResponses([ctx=>{
        const names = getCurrentTools(ctx.messages).map(t=>t.name);
        assert.equal(names.includes("plugin_background_job"), !active && allowed);
        if (active) assert.deepEqual(names.sort(), plugins.slice(0,7).sort());
        else {
          assert.ok(names.includes("read") && names.includes("plugin_skill_search"));
          if (!local) assert.ok(names.includes("plugin_operator_rules"));
        }
        const prompt = getCurrentSystemPrompt(ctx.messages);
        assert.equal(prompt.includes("search-instruction-marker"), !active);
        assert.equal(prompt.includes("For an enduring operator correction"), !active);
        return fauxAssistantMessage("ok");
      }]);
      assert.equal(await session.prompt("check tools"), "ok");
    }
  } finally { await session.dispose(); }
});
