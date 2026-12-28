import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SettingsService } from '../src/settings.js';
import { plannedRoute, validateRouting } from '../src/work-routing.js';
import { dispatcherConfig } from '../src/dispatcher-config.js';

const layer = (prefix: string, mode = 'active') => {
  const m = (name: string) => `p/${prefix}-${name}`;
  return {
    modelRoles: { enabled: true, roles: Object.fromEntries(['dispatcher', 'simple', 'medium', 'high', 'validator'].map(k => [k, { model: m(k), thinking: 'medium' }])) },
    dispatcher: { enabled: true, concurrentRequests: true, strategy: 'sequential', routing: { mode, profiles: [{
      main: m('main'), coordinate: true, routine: 'main', analysis: 'high',
      workers: ['dispatcher', 'simple', 'medium', 'high'].map(m), validators: [m('validator')] }] } },
  };
};

test('new roles and the models they may use become active together', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'routing-live-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, 'settings.d'));
  const file = path.join(home, 'settings.d', 'zz.yaml');
  await writeFile(file, JSON.stringify(layer('old')));
  const settings = new SettingsService(path.join(home, 'settings.local.yaml'), {});
  await settings.load();
  const plan = (main: string) => plannedRoute(settings.effective().dispatcher?.routing, settings.effective().modelRoles, main);
  assert.equal(plan('p/old-main')?.planner, 'p/old-dispatcher');

  await writeFile(file, JSON.stringify(layer('new')));
  await settings.reload();
  assert.equal(plan('p/new-main')?.planner, 'p/new-dispatcher');
  assert.equal(plan('p/new-main')?.validator, 'p/new-validator');
  assert.deepEqual(settings.restartPending, []);

  await writeFile(file, JSON.stringify({ ...layer('new'), dispatcher: { ...layer('new').dispatcher, capacity: 9 } }));
  await settings.reload();
  assert.deepEqual(settings.restartPending, ['dispatcher']);
  assert.notEqual(settings.effective().dispatcher?.capacity, 9);

  await writeFile(file, JSON.stringify(layer('new', 'observe')));
  await settings.reload();
  assert.deepEqual(settings.restartPending, ['dispatcher']);
  assert.equal(settings.effective().dispatcher?.routing?.mode, 'active');
});

test('the running dispatcher receives reloaded routing profiles', async () => {
  const source = await readFile(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.match(source, /reloadRuntimeSettings = async[^]*?dispatchPolicy\.routing\.profiles = nextRouting\.profiles;/);
});

test('routing accepts the same gateway model names as model roles', () => {
  const profile = { main: 'gw/main', routine: 'main' as const, analysis: 'high' as const, workers: ['gw/vendor/coder'], validators: ['gw/vendor/judge'] };
  assert.doesNotThrow(() => validateRouting({ mode: 'active', profiles: [profile] }));
  assert.doesNotThrow(() => dispatcherConfig({ enabled: true, concurrentRequests: true, rules: [{ match: {}, model: 'gw/vendor/coder' }] }));
  for (const bad of ['coder', 'gw/', 'gw//coder', '/coder', 'gw/vendor/', 'gw/co der'])
    assert.throws(() => validateRouting({ mode: 'active', profiles: [{ ...profile, workers: [bad] }] }), /Invalid dispatcher routing profile/);
});
