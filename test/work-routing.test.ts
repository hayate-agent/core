import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Harness } from '../src/harness.js';
import { ExecutionStore } from '../src/execution.js';
import { Dispatcher } from '../src/dispatcher.js';
import { FakeRuntime, MemoryChannel, msg } from './fakes.js';
import {
  CoordinationGuard,
  validateRouting,
  requireLocalEvidence,
  decisionBinding,
  plannedRoute,
  allowsPlan,
  routeWork,
} from '../src/work-routing.js';
import { dispatcherConfig } from '../src/dispatcher-config.js';
import { decideWork, readScope, type RoutingPolicy } from '../src/work-routing.js';

const policy: RoutingPolicy = {
  mode: 'active',
  profiles: [
    { main: 'p/premium', routine: 'simple', analysis: 'main', workers: ['p/cheap'], validators: ['p/check'] },
    { main: 'p/local', routine: 'main', analysis: 'high', workers: ['p/strong'], validators: ['p/check'] },
  ],
};
const roles = {
  enabled: true,
  roles: { validator: { model: 'p/check' }, simple: { model: 'p/cheap' }, high: { model: 'p/strong' } },
};
test('fallback is explicit, independent, and immutable across planned recovery', () => {
  const config = structuredClone(policy);
  const p = config.profiles[0];
  const models = { enabled: true, roles: { ...roles.roles, dispatcher:{model:'p/cheap'} } };
  const legacy = plannedRoute(config,models,p.main)!;
  p.validatorFallback = {model:'p/second',thinking:'medium'};
  assert.throws(() => validateRouting(config), /independent/);
  p.validators!.push('p/second');
  validateRouting(config);
  const bound = plannedRoute(config,models,p.main)!;
  assert.equal(bound.validatorFallback?.model,'p/second');
  assert.equal(legacy.validatorFallback,undefined);
  assert.ok(allowsPlan(legacy,bound));
  assert.ok(!allowsPlan(bound,legacy));
  p.validatorFallback.thinking = 'low';
  assert.ok(!allowsPlan(bound,plannedRoute(config,models,p.main)));
  p.workers.push('p/second');
  assert.throws(() => validateRouting(config), /independent/);
});

const routine = 'Prüfe config.json auf DEBUG';
const hard = 'Analysiere src/state.ts';
test('route by configured capability, not difficulty inferred from file length or price', () => {
  assert.equal(decideWork(policy, roles, 'p/local', routine).kind, 'main');
  assert.equal(decideWork(policy, roles, 'p/premium', hard).kind, 'main');
  assert.equal(decideWork(policy, roles, 'p/premium', routine).kind, 'worker');
  assert.equal(decideWork(policy, roles, 'p/local', hard).kind, 'worker');
  assert.equal(decideWork(policy, { enabled: false }, 'p/local', hard).kind, 'denied');
  assert.equal(
    decideWork(policy, { enabled: true, roles: { high: { model: 'p/unapproved' } } }, 'p/local', hard).kind,
    'denied',
  );
  assert.equal(decideWork(undefined, roles, 'p/local', hard).kind, 'regular');
  assert.equal(
    decideWork({ ...policy, profiles: [{ ...policy.profiles[0], main: 'p/cheap' }] }, roles, 'p/cheap', routine).kind,
    'main',
  );
  assert.throws(() =>
    dispatcherConfig({
      enabled: true,
      concurrentRequests: true,
      strategy: 'sequential',
      routing: { ...policy, profiles: [{ ...policy.profiles[0], maxUsd: 1 }] },
    } as never),
  );
  for (const text of [
    'Prüfe a und b auf DEBUG',
    'Analysiere ../etc',
    'Analysiere /etc/passwd',
    'Analysiere x;bash',
    'Analysiere a und b',
    'Analysiere a\nwrite b',
    'Was ist eine Datei?',
  ])
    assert.equal(decideWork(policy, roles, 'p/local', text).kind, 'regular');
});
test('TypeSafe requires exact configured service and model; no implicit external transfer', () => {
  const service = { endpoint: 'https://decision.example/v1/systemone', model: 'judge' };
  const profile = { ...policy.profiles[0], typeSafe: service };
  const check = (target: typeof service) =>
    decisionBinding(profile, 'typesafe-dispatch', 'typesafe-completion', target);
  assert.match(check(service)!, /^[a-f0-9]{64}$/);
  assert.equal(check({ ...service, model: 'other' }), undefined);
  assert.equal(check({ ...service, endpoint: 'https://other.example/v1/systemone' }), undefined);
  assert.equal(decisionBinding(policy.profiles[0], 'typesafe-dispatch', 'typesafe-completion', service), undefined);
  assert.equal(decisionBinding(profile, 'other', 'legacy-llm', service), undefined);
  assert.equal(decisionBinding(profile, 'legacy-llm', 'legacy-llm'), 'legacy');
  const base = {
    enabled: true,
    concurrentRequests: true,
    strategy: 'sequential',
    routing: { ...policy, profiles: [profile] },
  };
  dispatcherConfig(base);
  assert.throws(() =>
    dispatcherConfig({
      ...base,
      routing: {
        ...policy,
        profiles: [{ ...profile, typeSafe: { ...service, endpoint: 'https://user:pass@example.com/v1/systemone' } }],
      },
    }),
  );
});
test('opt in only for sequential, reject duplicate, unbounded and typo policies', () => {
  const config = { enabled: true, concurrentRequests: true, strategy: 'sequential', routing: policy };
  assert.deepEqual(dispatcherConfig(config).routing, policy);
  assert.throws(() => dispatcherConfig({ ...config, strategy: 'direct' }));
  for (const routing of [
    { ...policy, profiles: [...policy.profiles, ...policy.profiles] },
    { ...policy, mode: 'enable' },
    { ...policy, profiles: [{ ...policy.profiles[0], workers: '*' }] },
    { ...policy, extra: true },
  ])
    assert.throws(() => dispatcherConfig({ ...config, routing } as never));
});
for (const mode of ['active', 'observe', 'local', 'unavailable', 'denied', 'changed', 'stop'] as const)
  test('host admission: ' + mode, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'route-'));
    writeFileSync(path.join(root, 'config.json'), 'DEBUG=true');
    const store = new ExecutionStore(path.join(root, 'ledger.json'));
    await store.load();
    const calls: string[] = [];
    const observed: string[] = [];
    let preflight = 0;
    const runtime = Object.assign(
      new FakeRuntime((text) => {
        calls.push('main');
        return text;
      }),
      {
        modelPreflight: async () => {
          preflight++;
          return { available: mode !== 'unavailable', thinkingSupported: true };
        },
      },
    );
    let dispatcher: Dispatcher;
    let changed = false;
    const stop = new AbortController();
    const h: Harness = new Harness({
      runtime,
      executionStore: store,
      taskLifecycle: { enabled: true, explicitChatJobs: true },
      routeWork: (input, main, signal) =>
        routeWork(input, main, AbortSignal.any([signal, stop.signal]), {
          policy: mode === 'observe' ? { ...policy, mode } : policy,
          roles: () => (changed ? undefined : roles),
          harness: h,
          dispatcher,
          cwd: () => root,
          observe: (k) => observed.push(k),
          guard: async () => {
            if (mode === 'denied') throw Error('policy');
            if (mode === 'changed') changed = true;
            if (mode === 'stop') stop.abort();
          },
        }),
    });
    h.addChannel(new MemoryChannel());
    h.onStateChange = async () => {};
    dispatcher = new Dispatcher(
      store,
      {
        name: 'sequential',
        version: 1,
        replaySafe: false,
        async execute(task) {
          calls.push(task.fixedRead!.worker.model);
          return 'checked';
        },
      },
      1,
      async () => {},
      () => {},
      (key) => h.dependencyCheckpoint(key),
    );
    await dispatcher.start();
    t.after(async () => {
      await dispatcher.stop();
      await h.stop(0);
      rmSync(root, { recursive: true, force: true });
    });
    await h.accept({
      ...msg(routine, 'owner'),
      id: 'fresh',
      operatorSurface: true,
      turn: { model: mode === 'local' ? 'p/local' : 'p/premium' },
    });
    await h.drained();
    assert.deepEqual(observed, [mode === 'local' ? 'main' : 'worker']);
    const local = mode === 'local' || mode === 'observe';
    assert.equal(preflight, local ? 0 : mode === 'unavailable' ? 1 : 2);
    if (mode === 'active') {
      assert.equal(store.list().length, 1);
      const task = store.list()[0];
      await dispatcher.waitForExecution(task.id);
      assert.equal(task.dependency?.original, routine);
    } else assert.equal(store.list().length, 0);
    assert.deepEqual(calls, local ? ['main'] : mode === 'active' ? ['p/cheap'] : []);
  });
for (const early of ['waiting', 'completed'] as const)
  test('a routing receipt is not a result; Main gets the verified answer once: ' + early, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'route-final-'));
    writeFileSync(path.join(root, 'config.json'), 'DEBUG=true');
    const file = path.join(root, 'ledger.json');
    const store = new ExecutionStore(file);
    await store.load();
    const runtime = Object.assign(new FakeRuntime(() => 'Line 1: DEBUG=true'), {
      modelPreflight: async () => ({ available: true, thinkingSupported: true }),
    });
    const channel = new MemoryChannel();
    const checks: string[] = [];
    const handoffs: (string | undefined)[] = [];
    let dispatcher: Dispatcher;
    const h: Harness = new Harness({
      runtime,
      executionStore: store,
      taskLifecycle: { enabled: true, explicitChatJobs: true },
      routingBoundary: (input, main) => {
        if (input.source === 'host') handoffs.push(main);
      },
      hostEventAllowed: (input) =>
        store.list(input.sessionKey).some((e) => e.id === input.hostEvent?.executionId && e.status === 'completed'),
      completionCheck: async (input) => {
        checks.push(input.source);
        return { state: input.source === 'host' ? 'completed' : early };
      },
      routeWork: (input, main, signal) =>
        routeWork(input, main, signal, {
          policy,
          roles: () => roles,
          harness: h,
          dispatcher,
          cwd: () => root,
          observe: () => {},
          guard: async () => {},
        }),
    });
    h.addChannel(channel);
    h.onStateChange = async () => {};
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delivered: string[] = [];
    dispatcher = new Dispatcher(
      store,
      {
        name: 'sequential',
        version: 1,
        replaySafe: false,
        async execute() {
          await gate;
          return 'DEBUG=true';
        },
      },
      1,
      async (event) => {
        if (event.type !== 'result') return;
        delivered.push(event.id);
        await h.accept({
          id: 'dispatch-event:' + event.id,
          source: 'host',
          sessionKey: event.parent,
          hostEvent: { executionId: event.executionId },
          text: event.text,
          replyTo: msg('').replyTo,
        });
      },
      () => {},
      (key) => h.dependencyCheckpoint(key),
    );
    await dispatcher.start();
    t.after(async () => {
      release();
      await dispatcher.stop();
      await h.stop(0);
      rmSync(root, { recursive: true, force: true });
    });
    await h.accept({ ...msg(routine, 'owner'), id: 'fresh', operatorSurface: true, turn: { model: 'p/premium' } });
    await h.drained();
    const row = store.list()[0];
    const parent = runtime.sessions.get(row.parent)!;
    parent.model = 'p/later-selection';
    release();
    assert.ok(store.taskIsOpen(row.dependency!.taskRef!), 'receipt must not close the carrier');
    await dispatcher.waitForExecution(row.id);
    await dispatcher.flushEvents();
    await h.drained();
    assert.equal(delivered.length, 1);
    assert.deepEqual(checks, ['channel', 'host']);
    assert.deepEqual(handoffs, ['p/premium']);
    assert.equal(parent.options.at(-1)?.model, 'p/premium');
    assert.equal(parent.model, 'p/later-selection');
    assert.equal(channel.texts().filter((text) => text.includes('DEBUG=true')).length, 1);
    assert.equal(store.list().length, 1);
  });
test('a small Main claiming success without the mandatory read cannot publish it', async (t) => {
  const runtime = new FakeRuntime(() => 'unverified success');
  const channel = new MemoryChannel();
  const decision = decideWork(policy, roles, 'p/local', routine);
  assert.throws(() => requireLocalEvidence(decision, [{ name: 'read', error: true, result: 'failed' }]));
  requireLocalEvidence(decision, [{ name: 'read', error: false, result: 'DEBUG=true' }]);
  const h = new Harness({
    runtime,
    taskLifecycle: { enabled: true, explicitChatJobs: true },
    checkRouteEvidence: (_, tools) => requireLocalEvidence(decision, tools),
  });
  h.addChannel(channel);
  t.after(() => h.stop(0));
  await h.accept({ ...msg(routine, 'owner'), id: 'false-success', operatorSurface: true });
  await h.drained();
  assert.doesNotMatch(channel.texts().join(' '), /unverified success/);
  assert.match(channel.texts().join(' '), /missing successful read/);
});
test('routing refreshes cached selection before recall; explicit turn selection still wins', async (t) => {
  const runtime = new FakeRuntime();
  const open = runtime.open.bind(runtime);
  let selected = 'p/premium';
  runtime.open = async (...args) => {
    const session = await open(...args);
    session.refreshRoutingSelection = async () => {
      await session.setModel!(selected);
    };
    return session;
  };
  const seen: string[] = [];
  const h = new Harness({
    runtime,
    taskLifecycle: { enabled: true, explicitChatJobs: true },
    routingBoundary: (_, model) => seen.push('before:' + model),
    routeWork: async (input, main) => {
      seen.push(decideWork(policy, roles, main, input.text).kind);
      return undefined;
    },
  });
  h.addChannel(new MemoryChannel());
  t.after(() => h.stop(0));
  for (const id of ['one', 'two', 'three']) {
    await h.accept({
      ...msg(routine, 'owner'),
      id,
      operatorSurface: true,
      ...(id === 'three' ? { turn: { model: 'p/premium' } } : {}),
    });
    await h.drained();
    selected = 'p/local';
  }
  assert.deepEqual(seen, ['before:p/premium', 'worker', 'before:p/local', 'main', 'before:p/premium', 'worker']);
});
test('coordinator redirects once, denies unknown tools and forbidden changes without blocking status', () => {
  const guard = new CoordinationGuard(),
    input = msg('investigate');
  const active = { ...policy, profiles: [{ ...policy.profiles[0], coordinate: true }] };
  assert.equal(decideWork(active, roles, 'p/premium', input.text).kind, 'coordinate');
  assert.throws(() => guard.guard(input, 'bash', {}, true), /dispatcher once/);
  assert.throws(() => guard.guard(input, 'codemode', {}, true), /cannot perform/);
  assert.throws(() => guard.guard(input, 'plugin_unknown', {}, true), /cannot perform/);
  guard.guard(input, 'plugin_dispatch', { action: 'status' }, false);
  guard.guard(input, 'plugin_dispatch', { action: 'submit', task: input.text }, true);
  assert.throws(() => plannedRoute(active, roles, 'p/premium'), /planner/);
  const route = plannedRoute(
    active,
    { ...roles, roles: { ...roles.roles, dispatcher: { model: 'p/cheap' } } },
    'p/premium',
  )!;
  assert.ok(allowsPlan(route, route, 'p/cheap'));
  assert.ok(!allowsPlan(route, { ...route, workers: ['p/strong'] }, 'p/strong'));
  assert.ok(!allowsPlan(route, { ...route, validator: 'p/other' }));
  assert.ok(!allowsPlan(route, { ...route, roleModels: { simple: 'p/strong' } }, 'p/cheap'));
  assert.ok(!allowsPlan(route, { ...route, decisions: 'a'.repeat(64) }));
});
test('automatic continuation can inspect decisions status without a matching turn owner', () => {
  const guard = new CoordinationGuard();
  const continuation = { ...msg('continue'), id: 'new-turn', source: 'cron' as const, taskId: 'turn:original' };
  guard.guard(continuation, 'plugin_dispatch', { action: 'status', id: 'mine' }, true);
  guard.guard(continuation, 'plugin_dispatch_decisions', { action: 'status', id: 'mine' }, true);
  for (const action of ['read', 'consolidate']) {
    assert.throws(() => new CoordinationGuard().guard(continuation, 'plugin_dispatch_decisions', { action, id: 'mine' }, true));
  }
  // A follow-up order may correct the chat's worker; stopping it or answering for the operator needs the operator's message.
  for (const owner of [undefined, { id: 'other' }]) {
    guard.guard(continuation, 'plugin_dispatch', { action: 'decide', id: 'mine' }, true, owner);
    for (const action of ['status', 'result']) guard.guard(continuation, 'plugin_work', { action }, true, owner);
    for (const action of ['answer', 'cancel', 'pause', 'resume']) assert.throws(() => new CoordinationGuard().guard(continuation, 'plugin_dispatch', { action, id: 'mine' }, true, owner));
    for (const action of ['steer', 'cancel']) assert.throws(() => new CoordinationGuard().guard(continuation, 'plugin_work', { action }, true, owner));
  }
  assert.throws(() => new CoordinationGuard().guard(continuation, 'plugin_dispatch', { action: 'decide' }, true));
  assert.throws(() => new CoordinationGuard().guard({ ...continuation, taskId: undefined }, 'plugin_dispatch', { action: 'decide', id: 'mine' }, true));
});
test('coordinator can clarify and inspect its execution without taking over or replacing it', () => {
  const guard = new CoordinationGuard();
  const current = { ...msg('Nochmal!'), id: 'auth', operatorSurface: true as const };
  const call = { action: 'submit', requestId: 'one', task: 'Verify release 7ad1cc4' };
  guard.guard(current, 'plugin_dispatch', call, true);
  assert.throws(() => guard.guard(current, 'plugin_dispatch', call, false));
  assert.throws(() => guard.guard({ ...current, text: 'x'.repeat(8001) }, 'plugin_dispatch', call, true));
  const plannedRoute = { version: 1 as const, main: 'p/main', validator: 'p/check', planner: 'p/work', workers: ['p/work'] };
  const owned = (tool: string, action: string, id = 'mine') => guard.guard({ ...current, source: 'host' }, tool, { action, id }, true, { id: 'mine', plannedRoute });
  assert.throws(() => guard.guard({ ...current, source: 'host' }, 'plugin_dispatch', { action: 'decide', id: 'fixed' }, true, { id: 'fixed' }));
  owned('plugin_dispatch', 'decide');
  owned('plugin_dispatch_decisions', 'status');
  // Status checks conversation ownership in the plugin, not the turn owner.
  owned('plugin_dispatch_decisions', 'status', 'other');
  for(const action of ['read','consolidate']) {
    owned('plugin_dispatch_decisions',action);
    assert.throws(()=>owned('plugin_dispatch_decisions',action,'other'));
  }
  assert.throws(()=>owned('plugin_dispatch_decisions','retry'));
  owned('plugin_dispatch_recovery', 'evidence');
  assert.throws(() => owned('plugin_dispatch', 'decide', 'other'));
  assert.throws(() => owned('plugin_dispatch_recovery', 'evidence', 'other'));
  assert.throws(() => owned('plugin_dispatch_recovery', 'continue'));
  assert.throws(() => owned('plugin_dispatch', 'submit'));
  assert.throws(() => owned('bash', 'run'));
});
test('only bound automatic assessment holds may reach evidence-checked recovery', () => {
  const guard = new CoordinationGuard();
  const taskId = 'turn:one';
  const owner = {id:'mine', plannedRoute:{version:1 as const,main:'p/main',validator:'p/check',planner:'p/work',workers:['p/work']},
    status:'paused' as const, diagnosticCode:'assessment-blocked' as const, dependency:{ taskId, depth:0, original:'fix' }};
  const input = {...msg('resume'),source:'cron' as const,taskId};
  const action = {action:'continue',id:'mine'};
  guard.guard(input,'plugin_dispatch_recovery',action,true,owner);
  const event = {...input,source:'host' as const,hostEvent:{executionId:'mine',assessmentStalled:{eventId:'notice'}}};
  guard.guard(event,'plugin_dispatch_recovery',action,true,{...owner,status:'blocked',diagnosticCode:'assessment-stalled'});
  const stalled={...owner,status:'blocked' as const,diagnosticCode:'worker-stalled' as const};
  guard.guard(event,'plugin_dispatch_recovery',action,true,stalled);
  assert.throws(()=>guard.guard(event,'plugin_dispatch_recovery',{...action,id:'foreign'},true,stalled));
  assert.throws(()=>guard.guard(event,'plugin_dispatch_recovery',action,true,{...stalled,parentContinuation:{requestId:'old',executionHash:'hash',evidence:'prior',fingerprint:'old',at:1}}));
  for (const request of [{...action,id:'other'}, {...action,action:'resume-paused'}])
    assert.throws(() => guard.guard(input,'plugin_dispatch_recovery',request,true,owner));
  for (const wrong of [{...owner,status:'running' as const}, {...owner,diagnosticCode:'manual-pause' as const},
      {...owner,parentContinuation:{requestId:'old',executionHash:'hash',evidence:'prior',fingerprint:'old',at:1}},
      {...owner,plannedRoute:undefined}])
    assert.throws(() => guard.guard(input,'plugin_dispatch_recovery',action,true,wrong));
  assert.throws(() => guard.guard({...input,taskId:'turn:other'},'plugin_dispatch_recovery',action,true,owner));
  assert.throws(() => guard.guard({...event,hostEvent:{executionId:'other'}},'plugin_dispatch_recovery',action,true,owner));
  assert.throws(() => guard.guard(input,'plugin_dispatch_recovery',action,false,owner));
});

test('a later operator turn can control prior dispatches via the parent-scoped tools without a planner', () => {
  const guard = new CoordinationGuard();
  const next = { ...msg('Warum nicht weiter?'), operatorSurface: true as const, id: 'later' };
  for (const [tool, actions] of [
    ['plugin_dispatch', ['decide', 'pause', 'resume', 'cancel', 'answer']],
    ['plugin_dispatch_recovery', ['evidence', 'continue', 'resume-paused']],
  ] as const) for (const action of actions) {
    guard.guard(next, tool, { action, id: 'previous' }, false);
    guard.guard(next, tool, { action, id: 'previous' }, false, { id: 'other-in-same-chat' });
    assert.throws(() => guard.guard(next, tool, { action }, false));
    assert.throws(() => guard.guard({ ...next, source: 'host' }, tool, { action, id: 'previous' }, false));
  }
  assert.throws(() => guard.guard(next, 'plugin_dispatch', { action: 'submit' }, false));
});
test('coordinator permits checklist and scoped settlement, not another owner or arbitrary control', () => {
  const guard = new CoordinationGuard();
  const input = { ...msg('inspect'), id: 'chat', operatorSurface: true as const };
  const plan = { action: 'propose-plan', execution: 'dispatch' };
  guard.guard(input, 'plugin_tasks', plan, true);
  const auto = { ...input, source: 'cron' as const, taskId: 'turn:1', taskRef: { id: 'order', generation: 1 } };
  guard.guard(auto, 'plugin_tasks', { action: 'propose-plan', id: 'order' }, true);
  guard.guard(auto, 'plugin_tasks', { action: 'close', id: 'order', evidence: 'verified' }, true);
  guard.guard(auto, 'plugin_task_continuation', { state: 'completed' }, true);
  guard.guard(auto,'plugin_dispatch_plan_history',{id:'prior',head:'f'.repeat(64)},true,{id:'current'});
  guard.guard(auto,'plugin_dispatch_recovery',{id:'prior',action:'evidence'},true,{id:'current'});
  assert.throws(()=>guard.guard(auto,'plugin_dispatch_recovery',{id:'prior',action:'continue'},true,{id:'current'}));
  const wait = {state:'waiting',taskId:'turn:1',next:'check the existing CI run',wait:{reason:'CI',retryAfterMs:120000,deadline:Date.now()+3600000}};
  guard.guard(auto, 'plugin_task_continuation', wait, true);
  guard.guard(input, 'plugin_task_continuation', wait, true);
  assert.throws(() => guard.guard(auto,'plugin_task_continuation',{...wait,taskId:'other'},true));
  assert.throws(() => guard.guard(input,'plugin_task_continuation',wait,true,{id:'unrelated'}));
  assert.throws(() => guard.guard(auto,'plugin_task_continuation',{...wait,wait:undefined},true));
  assert.throws(() => guard.guard(auto, 'plugin_tasks', plan, true));
  assert.throws(() => guard.guard(input, 'plugin_tasks', plan, false));
  assert.throws(() => guard.guard(auto, 'plugin_tasks', { action: 'close', id: 'other', evidence: 'claim' }, true));
  assert.throws(() => guard.guard(auto, 'plugin_task_continuation', { state: 'completed', taskId: 'other' }, true));
  assert.throws(() => guard.guard(auto, 'plugin_task_continuation', { state: 'continue' }, true));
  assert.throws(() => guard.guard(auto, 'plugin_tasks', { action: 'reopen' }, true));
  for (const action of ['close', 'reopen', 'clarify']) guard.guard({ ...msg('Schließ den Auftrag'), id: 'op', operatorSurface: true as const }, 'plugin_tasks', { action, id: 'other' }, true);
});
test('one regular file only; reject other tools, paths and symlink substitutions', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fixed-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  writeFileSync(file, '{}');
  symlinkSync(file, path.join(dir, 'link'));
  assert.ok(readScope(dir, 'config.json', 'read', { path: 'config.json' }));
  for (const tool of ['bash', 'codemode', 'write', 'edit', 'plugin_dispatch'])
    assert.ok(!readScope(dir, 'config.json', tool, { path: 'config.json' }));
  for (const name of ['../config.json', 'link', 'missing', '/tmp/other', './config.json', '@config.json'])
    assert.ok(!readScope(dir, 'config.json', 'read', { path: name }));
  assert.ok(!readScope(dir, 'link', 'read', { path: 'link' }));
});
