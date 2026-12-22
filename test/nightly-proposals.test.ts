import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import nightly from '../src/builtin-plugins/nightly-default.js';
import { ImprovementController, type NightState } from '../src/improvement.js';
import { deliveryBatch, nightlyProposals } from '../src/nightly-proposals.js';
import { Harness } from '../src/harness.js';
import { FakeRuntime } from './fakes.js';
import type { ExperimentReceipt } from '../src/improvement-receipt.js';
import type { Inbound } from '../src/types.js';

const sample = (n: number): ExperimentReceipt => ({ execution:'performed', hypothesis:`claim ${n}`, baseline:'0/10',
  candidate:`fix ${n}`, evidence:'9/10 token=private https://user:pass@example.com/test?secret=hidden', outcome:'improved',
  delivery:{ stream:'upstream',status:'blocked',blocker:'Needs independent review' } });
const state = (): NightState => ({version:1,night:'2026-11-12',turns:0,results:['never render raw messages'],
  experiments:[{...sample(0),delivery:{stream:'instance',status:'local'}}, {...sample(1),outcome:'rejected',delivery:undefined}],
  deliveryBacklog:Array.from({length:10},(_,i)=>sample(i+2))});

test('current and historical ratings, scope, redacted evidence, next action, no raw turns or arbitrary paths', async t => {
  const home=await mkdtemp(path.join(os.tmpdir(),'night-view-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const dir=path.join(home,'improvement');
  await mkdir(path.join(dir,'reports'),{recursive:true});
  const current=state();
  await writeFile(path.join(dir,'state.json'),JSON.stringify(current));
  const view=(args:string)=>nightlyProposals(home,args);
  assert.match(await view(''),/2 Versuche: 1 verbessert, 1 verworfen, 0 unklar/);
  assert.match(await view('self'),/nur diese Instanz · lokal/);
  assert.match(await view('unknown'),/verworfen · Ziel nicht angegeben/);
  assert.match(await view('open'),/11 offen, davon 10 blockiert/);
  const shared=await view('shared 2');
  assert.match(shared,/gemeinsam · auch andere Agenten · blockiert/);
  assert.match(shared,/Seite 2\/2/);
  const id=shared.match(/[a-f0-9]{16}/)![0];
  const detail=await view(`show ${id}`);
  assert.match(detail,/Ausgang: 0\/10/);
  assert.match(detail,/Bewertung \/ Beleg: 9\/10/);
  assert.match(detail,/Blocker: Needs independent review/);
  assert.doesNotMatch(detail,/private|pass@|hidden|never render/);
  await writeFile(path.join(dir,'reports',current.night+'.json'),JSON.stringify(current));
  await writeFile(path.join(dir,'state.json'),'{bad');
  assert.equal(await view(`${current.night} show ${id}`),detail);
  assert.match(await view(''),/nicht lesbar/);
  assert.match(await view('../../state'),/nicht lesbar/);
  await symlink(path.join(dir,'reports',current.night+'.json'),path.join(dir,'reports','2026-11-13.json'));
  assert.match(await view('2026-11-13'),/nicht lesbar/);
});

test('blocked candidates rotate once per night; a changed stage is eligible, not a reworded blocker or deployed candidate', () => {
  const s=state();
  s.deliveryOffered=[];
  for(let turn=0;turn<20;turn++) {
    const batch=deliveryBatch(s);
    assert.ok(batch.stages.length<=4);
    if (!turn) assert.ok(batch.stages[0]?.endsWith(':local'));
    s.deliveryOffered.push(...batch.stages);
  }
  assert.equal(new Set(s.deliveryOffered).size,11);
  assert.equal(s.deliveryOffered.length,11);
  const delivery=s.deliveryBacklog![0]!.delivery!;
  delivery.blocker='Same review still needed';
  assert.deepEqual(deliveryBatch(s).stages,[]);
  delivery.status='integrated';
  assert.equal(deliveryBatch(s).stages.length,1);
  delivery.status='deployed';
  assert.equal(deliveryBatch(s).stages.length,0);
});

test('turn reservation persists delivery focus across restart; structured review changes update the same candidate',async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'night-stage-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  await mkdir(path.join(home,'improvement'));
  const file=path.join(home,'improvement/state.json');
  const s=state();
  await writeFile(file,JSON.stringify(s));
  const harness=new Harness({runtime:new FakeRuntime(),tickMs:60000});
  t.after(()=>harness.stop(1000));
  let input!:Inbound;
  harness.enqueue=i=>{input=i;};
  const controller=()=>new ImprovementController(home,harness,'UTC',()=>Date.parse('2026-11-12T23:30Z'),nightly);
  const first=controller();
  await first.tick(true);
  assert.match(input.text,/claim 0/);
  await first.before(input);
  const updated={...s.experiments![0],delivery:{stream:'instance',status:'blocked',blocker:'No versioned repository'}};
  await first.completed(input,'```improvement-experiment\n'+JSON.stringify(updated)+'\n```');
  const next=controller();
  await next.tick(false);
  const saved:NightState=JSON.parse(await readFile(file,'utf8'));
  assert.equal(saved.turns,1);
  assert.equal(saved.experiments?.length,2);
  assert.equal(saved.experiments?.[0]?.delivery?.blocker,'No versioned repository');
  assert.equal(saved.deliveryOffered?.length,4);
  assert.equal(saved.pendingDelivery?.length,4);
  assert.ok(saved.pendingDelivery!.every(key=>!saved.deliveryOffered!.includes(key)));
});
