import assert from "node:assert/strict";
import { test } from "node:test";
import { heavy } from "./heavy.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// A model picker (WebUI chat header) needs the usable models with the reasoning levels EACH supports. Real SDK catalog; only auth is replaced.
test("modelChoices lists every usable model with exactly the reasoning levels it supports", heavy(), async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "model-choices-"));
  try {
    const code = `
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {PiRuntime} from './src/runtime/pi.ts';
const home=process.env.TEST_HOME;
const model=(id,reasoning)=>({id,name:id,reasoning,input:['text'],contextWindow:32000,maxTokens:1000});
await writeFile(home+'/models.json',JSON.stringify({providers:{test:{baseUrl:'http://127.0.0.1:1/v1',api:'openai-completions',apiKey:'synthetic-test-only',models:[model('thinker',true),model('plain',false)]}}}));
const models=await ModelRuntime.create({modelsPath:home+'/models.json'});
models.checkAuth=async()=>({configured:true,authorized:true});
const runtime=new PiRuntime({cwd:home,sessionsDir:home+'/sessions',skillPaths:[],tools:[],personaSections:async()=>[],approvals:{mode:'off',tools:[]},model:'test/thinker',thinking:'medium'});
runtime.modelsRuntime=models;
const choices=await runtime.modelChoices();
const mine=choices.filter(item=>item.ref.startsWith('test/'));
assert.deepEqual(mine.map(item=>item.ref).sort(),['test/plain','test/thinker']);
const by=Object.fromEntries(mine.map(item=>[item.ref,item.reasoning]));
assert.deepEqual(by['test/plain'],['off'],'a model without reasoning offers only off');
assert.ok(by['test/thinker'].includes('off')&&by['test/thinker'].includes('medium')&&by['test/thinker'].includes('high'),'a reasoning model offers its levels: '+by['test/thinker']);
for(const item of choices){assert.match(item.ref,/^[^\\s]+\\/[^\\s]+$/);assert.ok(item.reasoning.every(level=>['off','minimal','low','medium','high','xhigh','max'].includes(level)));}
assert.deepEqual((await runtime.models()).filter(ref=>ref.startsWith('test/')).sort(),['test/plain','test/thinker'],'the same models as the plain list');
`;
    await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: path.resolve("."), env: { ...process.env, PI_CODING_AGENT_DIR: home, TEST_HOME: home }, timeout: 30000,
    });
  } finally { await rm(home, { recursive: true, force: true }); }
});
