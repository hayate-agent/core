import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginTool } from '../src/plugins.js';
import type { Address, Channel, CommandStatus, Inbound } from '../src/types.js';
import { commandReporter, workflowTarget, withWorkflowProgress } from '../src/workflow-progress.js';

const destination = { channel: 'workspaces', target: 'chat' };
function fixture(name: string, execute: PluginTool['execute'], target = () => destination as Address | undefined) {
  const rows: CommandStatus[] = [];
  const channel: Channel = { name: 'workspaces', async start() {}, async stop() {}, async send() {},
    commandStatus(to, row) { assert.deepEqual(to, destination); rows.push(row); } };
  const tool: PluginTool = {name, execute, parameters: {type:'object'}, description:'test'};
  const wrapped = withWorkflowProgress(tool, target, () => new Map([[channel.name, channel]]));
  return {tool, wrapped, rows, channel};
}

for (const worker of [false,true]) test(`workflow phases reach only the originating workspace, worker=${worker}`, async () => {
  const input: Inbound = { id:'turn', text:'', source:worker?'api':'channel', sessionKey:worker?'dispatch:claim':'plugin:workspaces:chat',
    replyTo:worker?{channel:'dispatch',target:'claim'}:destination };
  let calls = 0;
  const result = JSON.stringify({committed:true,pushed:true,branch:'PRIVATE'});
  const {wrapped, rows} = fixture('plugin_commit_and_push', async (args,ctx) => {
    calls++;
    assert.equal(args.target, 'elsewhere');
    ctx.reportProgress?.('Validation policy'); ctx.reportProgress?.('PRIVATE');
    ctx.reportProgress?.('Review and validation'); ctx.reportProgress?.('Commit and push');
    return result;
  }, () => workflowTarget(input, () => worker ? destination : undefined));
  assert.equal(await wrapped.execute({target:'elsewhere'}, {sessionKey:input.sessionKey}),result);
  assert.equal(calls,1);
  assert.deepEqual(rows.map(row=>row.phase),['Repository','Validation policy','Review and validation','Commit and push','Workflow result']);
  assert.deepEqual(rows.map(row=>row.seq),[1,2,3,4,5]);
  assert.equal(new Set(rows.map(row=>row.runId)).size,1);
  assert.equal(rows.at(-1)?.state,'completed');
  assert.ok(rows.every(row=>row.command==='commit-and-push'));
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE|elsewhere/);
});

test('no guessed destinations, no cards for unrelated tools or non-workspace addresses', async () => {
  assert.equal(workflowTarget(undefined,()=>destination),undefined);
  assert.equal(workflowTarget({id:'i',source:'api',text:'',sessionKey:'s',replyTo:{channel:'api',target:'s'}},()=>destination),undefined);
  const {wrapped,rows}=fixture('plugin_commit_and_push',async (_,ctx)=>{ assert.equal(ctx.reportProgress,undefined);return 'ok'; },()=>{throw Error('missing');});
  assert.equal(await wrapped.execute({}, {sessionKey:'s'}),'ok'); assert.deepEqual(rows,[]);
  const other=fixture('plugin_read',async ()=>''); assert.equal(other.wrapped,other.tool);
});

test('blocked, unknown and failed outcomes are distinct and never retried',async ()=>{
  const blocked=fixture('plugin_pr_review_workflow',async()=>'{"reviewId":"r","outcome":"blocked"}');
  await blocked.wrapped.execute({action:'review'},{sessionKey:'s'});
  assert.equal(blocked.rows.at(-1)?.state,'blocked');
  const unknown=fixture('plugin_commit_and_push',async()=>'{"committed":true,"pushed":false}');
  await unknown.wrapped.execute({},{sessionKey:'s'}); assert.equal(unknown.rows.at(-1)?.state,'unknown');
  let calls=0;
  const fail=fixture('plugin_commit_and_push',async()=>{calls++; throw Error('private');});
  fail.channel.commandStatus=()=>{throw Error('offline');};
  await assert.rejects(fail.wrapped.execute({},{sessionKey:'s'}),/private/); assert.equal(calls,1);
  const rows:CommandStatus[]=[];
  const report=commandReporter('test',row=>rows.push(row));
  report('Review');report('Review','blocked');report('Returned','completed');
  assert.deepEqual(rows.map(row=>row.state),['running','blocked']);
});
