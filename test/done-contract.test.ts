import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../src/execution.js';
import { DONE_CONTRACT_POLICY, doneContract, createDoneContract, refineDoneContract, validDoneContract, acceptanceGap, gapIdentity } from '../src/done-contract.js';
import { renderCompletionPrompt } from '../src/completion-budget.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';
import { assessCompletion } from './completion-selected.js';
import { completionPrompt } from '../src/builtin-plugins/completion-prompt.js';

test('all completion strategies receive the exact working-agent acceptance policy', () => {
  const request = 'Fix both installed agents; preserve permission boundaries';
  const prompt = renderCompletionPrompt(() => 'strategy-specific evidence',
    { source: 'host', sessionKey: 'fixture', text: request }, 'next step is executable', { task: request }, () => 1);
  assert.ok(prompt?.startsWith(DONE_CONTRACT_POLICY));
  assert.match(doneContract(request, [{ id: 'verify', status: 'open' }]), /"id":"verify"/);
  assert.match(DONE_CONTRACT_POLICY, /announced reachable next step must be executed/);
});
test('contract identity survives serialization; refinements preserve original criteria and constraints', () => {
  const contract = createDoneContract('Fix Pi and Hayate; do not activate', 'order:1', [
    { id: 'K1', outcome: 'Pi repaired', evidence: 'Regression passes' },
    { id: 'K2', outcome: 'Hayate repaired', evidence: 'Regression passes' },
  ]);
  assert.ok(validDoneContract(JSON.parse(JSON.stringify(contract))));
  assert.equal(validDoneContract({ ...contract, request: 'Activate everything' }), false);
  for (const criteria of [[null], [undefined], [{}]]) assert.equal(validDoneContract({ ...contract, criteria }), false);
  const refined = refineDoneContract(contract, [{ id: 'K3', outcome: 'No replay after restart', evidence: 'Restart test' }]);
  assert.notEqual(refined.version, contract.version);
  assert.deepEqual(refined.criteria.slice(0, 2), contract.criteria);
  assert.throws(() => refineDoneContract(contract, [{ id: 'K1', outcome: 'Skip Pi', evidence: 'none' }]), /cannot be rewritten/);
  const gap = { contractVersion: contract.version, criterionId: 'K2', observed: 'Pi regression passed', missing: 'Hayate regression absent' };
  assert.deepEqual(acceptanceGap(gap, contract), gap);
  assert.equal(acceptanceGap({ ...gap, criterionId: 'invented' }, contract), undefined);
  assert.equal(acceptanceGap({ ...gap, contractVersion: refined.version }, contract), undefined);
  assert.equal(gapIdentity(gap), gapIdentity({ ...gap, missing: 'HAYATE   regression absent' }));
  const capacity = createDoneContract(contract.request, contract.scope, Array.from({ length: 49 }, (_, i) => ({ id: `K${i}`, outcome: `Required outcome ${i}`, evidence: 'Proof' })));
  const extended = refineDoneContract(capacity, [{ id: 'reopened', outcome: 'Additional authorized outcome', evidence: 'Proof' }]);
  assert.equal(extended.criteria.length, 50);
  assert.deepEqual(extended.criteria.slice(0, 49), capacity.criteria, 'earlier obligations remain intact');
  assert.ok(validDoneContract(JSON.parse(JSON.stringify(extended))), 'reopened order remains serializable and valid beyond one plan capacity');
});

for (const lifecycle of [false, true]) test(`Main persists before execution; repeated criterion gap cannot turn fresh reads into more work (task lifecycle=${lifecycle})`, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dod-lifecycle-'));
  const store = new ExecutionStore(path.join(home, 'executions.json')); await store.load();
  let turns = 0, saved = false;
  const runtime = new FakeRuntime(() => {
    turns++; assert.ok(saved, 'host contract saved before first prompt');
    const current = h.sessions.get('mem:room1')!.current!;
    assert.ok(validDoneContract(current.doneContract));
    return 'Same required regression remains absent';
  });
  const h = new Harness({ runtime, ...(lifecycle ? { executionStore: store, taskLifecycle: { enabled: true } } : {}), completionCheck: async input => assessCompletion({ review: async () => JSON.stringify({
    state: 'continue', next: 'Implement the missing regression', acceptance: { contractVersion: input.doneContract!.version,
      criterionId: 'K0', observed: 'Source inspection is complete', missing: 'Required regression absent' },
  }) }, input, 'Source inspected', { task: input.doneContract!.request }, new AbortController().signal,
    undefined, Date.now, completionPrompt) });
  h.addChannel(new MemoryChannel());
  h.onStateChange = async () => { if (h.snapshotSessions()[0]?.tasks?.some(t => t.doneContract)) saved = true; };
  try {
    await h.submit(msg('Repair the regression; never activate')); await h.drained();
    assert.equal(turns, 2, 'one specific correction, then reconcile contradictory demand without replay');
    const snapshot = h.snapshotSessions();
    const task = snapshot[0].tasks![0];
    assert.ok(task.doneContract); assert.equal(task.acceptanceDemands?.length, 1);
    assert.match(task.acceptanceSourceMark!, /^[a-f0-9]{64}$/);
    if (lifecycle) assert.ok(store.tasks()[0].revision > 1, 'technical outcomes changed revision without new operator sources');
    const restored = new Harness({ runtime: new FakeRuntime() });
    try { restored.restoreSessions(JSON.parse(JSON.stringify(snapshot)));
      assert.deepEqual(restored.snapshotSessions()[0].tasks![0].doneContract, task.doneContract);
      assert.deepEqual(restored.snapshotSessions()[0].tasks![0].acceptanceDemands, task.acceptanceDemands);
      assert.equal(restored.snapshotSessions()[0].tasks![0].acceptanceSourceMark, task.acceptanceSourceMark);
    } finally { await restored.stop(0); }
  } finally { await h.stop(0); await rm(home, { recursive: true, force: true }); }
});

test('Main does not treat new prose on the same host receipt as a different criterion gap',async()=>{
 let turns=0;
 const runtime=new FakeRuntime(()=> 'same evidence '+(++turns));
 const open=runtime.open.bind(runtime);
 runtime.open=async(key,options)=>{
  const session=await open(key,options),prompt=session.prompt.bind(session);
  session.prompt=async(text,opts)=>{
   for(const phase of ['start','end'] as const)opts?.onEvent?.({type:'tool',phase,name:'read',callId:'call-'+turns,fingerprint:phase==='start'?'a'.repeat(64):'b'.repeat(64)});
   return prompt(text,opts);
  };return session;
 };
 const h=new Harness({runtime,completionCheck:async input=>turns>3?{state:'completed'}:{state:'continue',next:'check deployment',
   progress:{advanced:true,fingerprint:'new label '+turns},acceptance:{contractVersion:input.doneContract!.version,criterionId:'K0',observed:'same receipt',missing:'new wording '+turns}}});
 h.addChannel(new MemoryChannel());h.onStateChange=async()=>{};
 try{await h.submit(msg('Verify deployment'));await h.drained();assert.equal(turns,2);
  assert.match(h.snapshotSessions()[0].tasks![0].acceptanceDemands![0].proof!,/^[a-f0-9]{64}$/);
 }finally{await h.stop(0)}
});
test('assessment invalidated by a pause does not consume a productive acceptance gap', async () => {
  const h = new Harness({ runtime: new FakeRuntime(() => 'Retained evidence'), completionCheck: async input => {
    h.paused = true;
    return {state: 'continue', next: 'Implement the missing regression', acceptance: {contractVersion: input.doneContract!.version,
      criterionId: 'K0', observed: 'Retained evidence', missing: 'Regression absent'}};
  }});
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {};
  try {
    await h.submit(msg('Repair and verify')); await h.drained();
    const task = h.snapshotSessions()[0].tasks![0];
    assert.equal(task.acceptanceDemands?.length ?? 0, 0);
    assert.equal(task.acceptanceSourceMark, undefined);
  } finally { await h.stop(0); }
});

test('the shared contract is measured inside the hard prompt bound, never sliced off', () => {
  const prompt = renderCompletionPrompt(() => 'x'.repeat(1020),
    { source: 'host', sessionKey: 'fixture', text: 'fix' }, 'reply', { task: 'fix' }, () => 1, 1024);
  assert.equal(prompt, undefined);
});
