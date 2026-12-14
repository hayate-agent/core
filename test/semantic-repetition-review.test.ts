import assert from 'node:assert/strict';
import test from 'node:test';
import { Harness, type DurableTask } from '../src/harness.js';
import { repetitions } from '../src/repetition-budget.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';
import { assessCompletion } from '../src/completion-check.js';
import { ValidatorRegistry } from '../src/validator.js';

const key = 'mem:room1';
function task(overrides: Partial<DurableTask> = {}): DurableTask {
  return { id: 'existing', original: 'Diagnose and deliver authorized correction', state: 'active', depth: 25,
    recoveryEnrollment: 'current', anchor: { id: 'existing', task: 'Diagnose and deliver authorized correction', receivedAt: 1 },
    repetition: { version: 1, progressPolicy: 2, repetitions: 25, attempts: 25, evidence: ['retained'] },
    lastReply: 'Base and candidate comparison located a setup race; correction remains unverified', ...overrides };
}
const useful = { state: 'continue' as const, next: 'Verify the corrected setup against unchanged base',
  repetitionReview: { evidence: 'Retained base comparison located a setup race', reason: 'Corrected setup has not yet been verified; compare without repeating deployment' } };

for (const restart of [false, true]) test(`independent useful action runs above 20 without counter reset; restart=${restart}`, async t => {
  let turns = 0, assessments = 0;
  const runtime = new FakeRuntime(() => { turns++; return 'Corrected setup verified; authorized outcome delivered'; });
  const h = new Harness({ runtime, completionCheck: async input => {
    assessments++;
    if (assessments === 1) {
      assert.equal(input.completionContext?.retained?.technical.repetitions, 25);
      return useful;
    }
    return { state: 'completed' };
  } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  const saved = task(restart ? { state: 'blocked', termination: 'productive_budget_exhausted', explicitBlocked: false,
    supervisorDecision: { verdict: 'continue' } } : {});
  h.restoreSessions([{ key, task: saved }]);
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.equal(assessments, 2); assert.equal(turns, 1);
  assert.equal(h.state(key).task?.state, 'completed');
  assert.equal(repetitions(h.state(key).task!), 26, 'admission did not fabricate progress or reset accounting');
  assert.ok(h.state(key).task!.repetition!.evidence.includes('retained'));
  assert.equal(h.state(key).task!.termination, undefined);
});

test('Main bounds independently justified alternatives without milestone claims', async t => {
  let turns = 0;
  const runtime = new FakeRuntime((_text, key) => {
    turns++; h.planContinuation(key, { state: 'continue', next: 'Working-model proposal' });
    return `Diagnostic branch ${turns} checked; required outcome still open`;
  });
  const h = new Harness({ runtime, progressEvidence: async () => 'unchanged', completionCheck: async () => turns < 30 ? {
    state: 'continue', next: `Inspect remaining branch ${turns + 1}`,
    repetitionReview: { evidence: `Eliminated diagnostic branch ${turns}`, reason: `Unexamined branch ${turns + 1} can resolve the criterion` },
  } : { state: 'completed' } });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  await h.accept(msg('Diagnose every authorized branch')); await h.drained();
  assert.ok(turns < 30); assert.equal(h.state(key).task?.state, 'blocked');
  assert.equal(h.state(key).task?.repetitionReviews?.length, 5);
  assert.equal(repetitions(h.state(key).task!), turns, 'justification is permission, not milestone credit');
});

for (const mode of ['technical', 'missing-review', 'blocked'] as const) test(`${mode} above 20 never executes or misreports arithmetic termination`, async t => {
  let assessments = 0;
  const runtime = new FakeRuntime(() => { throw Error('must not execute'); });
  const h = new Harness({ runtime, now: () => 1000, completionCheck: async (_i, _r, _s, diagnostic) => {
    assessments++;
    if (mode === 'technical') { diagnostic?.('technical'); return; }
    if (mode === 'blocked') return { state: 'blocked' };
    return { state: 'continue', next: 'Retry unchanged observations' };
  } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0)); h.restoreSessions([{ key, task: task() }]);
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.equal(assessments, 1); assert.equal(runtime.sessions.size, 0);
  const retained = h.state(key).task!;
  assert.equal(retained.termination, undefined); assert.equal(repetitions(retained), 25);
  if (mode === 'blocked') { assert.equal(retained.state, 'blocked'); assert.equal(retained.supervisorDecision?.verdict, 'blocked'); }
  else { assert.equal(retained.state, 'active'); assert.ok(retained.recoveryRetry); assert.equal(retained.recoveryAdmission, undefined); }
});

test('cross-task continuation consumes independent justification on the assessed target, never the source question', async t => {
  let turns = 0;
  const runtime = new FakeRuntime((_text, key) => {
    turns++;
    if (turns === 1) h.planContinuation(key, { taskId: 'existing', state: 'continue', next: useful.next });
    return 'Retained diagnostic result';
  });
  const h = new Harness({ runtime, completionCheck: async input => input.taskId === 'question' ? { state: 'completed' } : useful });
  h.addChannel(new MemoryChannel()); h.onStateChange = async () => {}; t.after(() => h.stop(0));
  h.restoreSessions([{ key, tasks: [task()] }]);
  await h.accept({ id: 'question', source: 'channel', sessionKey: key, text: 'Assess the existing correction' }); await h.drained();
  const target = h.state(key).tasks!.find(t => t.id === 'existing')!;
  const source = h.state(key).tasks!.find(t => t.id === 'question')!;
  assert.equal(turns, 2); assert.equal(target.state, 'blocked', 'same target justification cannot admit a second step');
  assert.equal(target.repetitionReviews?.length, 1); assert.equal(target.repetitionReviewFilter?.length, 1024);
  assert.equal(source?.repetitionReviews, undefined); assert.equal(source?.repetitionReviewFilter, undefined);
});

test('recovered Main episode cannot renew itself with 65 fresh justifications', async t => {
  let turns = 0, checks = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { turns++; return 'Diagnostic branch inspected'; }),
    completionCheck: async () => {
      const n = ++checks <= 65 ? checks : 1;
      return { ...useful, repetitionReview: { evidence: `Verified branch ${n}`, reason: `Untried alternative ${n}` } };
    } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0)); h.restoreSessions([{ key, task: task() }]);
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.equal(turns, 5); assert.equal(h.state(key).task?.state, 'blocked');
  assert.equal(h.state(key).task?.repetitionReviews?.length, 5);
  assert.equal(h.state(key).task?.repetitionReviewFilter?.length, 1024);
});

test('same evidence and same justification is retained as a semantic hold, not an endless permit', async t => {
  let turns = 0;
  const h = new Harness({ runtime: new FakeRuntime(() => { turns++; return 'Same result'; }), completionCheck: async () => useful });
  h.onStateChange = async () => {}; t.after(() => h.stop(0)); h.restoreSessions([{ key, task: task() }]);
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.equal(turns, 1); assert.equal(h.state(key).task?.state, 'blocked');
  assert.equal(h.state(key).task?.termination, undefined);
  await h.tick(); await h.drained(); assert.equal(turns, 1);
});

for (const override of [{ state: 'stopped' as const }, { expiresAt: 1 }, { explicitBlocked: true, state: 'blocked' as const },
  { state: 'blocked' as const, termination: 'productive_budget_exhausted' as const, supervisorDecision: { verdict: 'blocked' as const } }])
test(`review does not reopen real stop/hold ${JSON.stringify(override)}`, async t => {
  let calls = 0;
  const runtime = new FakeRuntime(); const h = new Harness({ runtime, now: () => 1000, completionCheck: async () => { calls++; return useful; } });
  h.onStateChange = async () => {}; t.after(() => h.stop(0)); h.restoreSessions([{ key, task: task(override) }]);
  await h.recoverTasks(); h.releaseRestored(); await h.drained(); await h.tick(); await h.drained();
  assert.equal(calls, 0); assert.equal(runtime.sessions.size, 0);
});

for (const mode of ['invalid-state', 'invalid-next', 'uncertain', 'wrong-action', 'matching-action'] as const)
test(`cross-check review belongs only to a valid exact continue verdict: ${mode}`, async () => {
  const registry = new ValidatorRegistry(); registry.register({ apiVersion: 1, name: 'classifier', version: 1, requiresModel: false,
    assess: async () => ({ state: 'continue', next: useful.next }) }); registry.select('classifier');
  const answer = { ...useful, ...(mode === 'invalid-state' ? { state: 'invalid' } : mode === 'invalid-next' ? { next: '' } :
    mode === 'uncertain' ? { state: 'uncertain' } : mode === 'wrong-action' ? { next: 'Unrelated action' } : {}) };
  const result = await assessCompletion({ review: async () => '' }, { source: 'channel', sessionKey: key, text: 'Original' },
    'Comparison', { task: 'Original' }, new AbortController().signal, undefined, Date.now, () => 'Authority', undefined, 2000, registry,
    async () => ({ model: 'judge', backend: { review: async () => JSON.stringify(answer) } }), true);
  assert.equal(result?.state, 'continue'); assert.equal(result?.next, useful.next);
  assert.deepEqual(result?.repetitionReview, mode === 'matching-action' ? useful.repetitionReview : undefined);
});

test('novel milestone from a mismatched cross-check never admits the retained classifier action above 20', async t => {
  const registry = new ValidatorRegistry(); registry.register({ apiVersion: 1, name: 'classifier', version: 1, requiresModel: false,
    assess: async request => ({ state: 'continue', next: useful.next, acceptance: { contractVersion: request.input.doneContract!.version,
      criterionId: 'K0', observed: 'Retained comparison', missing: 'Remaining verification' } }) }); registry.select('classifier');
  const runtime = new FakeRuntime();
  const h = new Harness({ runtime, completionCheck: (input, reply, signal) => assessCompletion({ review: async () => '' }, input, reply,
    { task: input.completionAnchor!.task }, signal, undefined, Date.now, () => 'Authority', undefined, 2000, registry,
    async () => ({ model: 'judge', backend: { review: async () => JSON.stringify({ state: 'continue', next: 'Different unreviewed action',
      progress: { advanced: true, fingerprint: 'novel-but-different-action' }, acceptance: { contractVersion: input.doneContract!.version,
        criterionId: 'K0', observed: 'Other result', missing: 'Other check' } }) } }), true) });
  h.onStateChange = async () => {}; t.after(() => h.stop(0)); h.restoreSessions([{ key, task: task() }]);
  await h.recoverTasks(); h.releaseRestored(); await h.drained();
  assert.equal(runtime.sessions.size, 0); assert.equal(h.state(key).task?.recoveryAdmission, undefined);
  assert.equal(h.state(key).task?.recoveryRetry?.diagnostic, 'invalid_response');
});

test('production completion adapter retains independent review but not working-model checkpoint authority', async () => {
  const registry = new ValidatorRegistry(); registry.register({ apiVersion: 1, name: 'judge', version: 1,
    assess: async request => {
      assert.match(request.promptText, /HOST REPETITION REVIEW/);
      return useful;
    } }); registry.select('judge');
  const result = await assessCompletion({ review: async () => '' }, { source: 'channel', sessionKey: key, text: 'Original' },
    'Retained comparison', { task: 'Original' }, new AbortController().signal, undefined, Date.now, () => 'Original authority',
    undefined, 2000, registry, undefined, true);
  assert.deepEqual(result?.repetitionReview, useful.repetitionReview);
});
