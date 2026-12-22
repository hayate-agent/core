import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseWorker, routingOverrides, withRouting } from '../src/dashboard-routing.js';
import { plannedRoute, routingProfile, validateRouting, allowsPlan, type RoutingPolicy } from '../src/work-routing.js';
import { dispatchPlanView } from '../src/dispatcher-sequential.js';

const policy: RoutingPolicy = {mode:'active',profiles:[{main:'p/main',followMain:true,coordinate:true,workers:['p/planner','p/q','p/g','p/s'],validators:['p/o','p/g'],routine:'main',analysis:'high',planning:{simple:'none',medium:'medium',simpleValidator:'medium'},typeSafe:{endpoint:'https://example.org/v1/systemone',model:'openjev-latest'}}]};
const roles={enabled:true,roles:{simple:{model:'p/q'},medium:{model:'p/g'},high:{model:'p/s'},dispatcher:{model:'p/planner'},validator:{model:'p/o'}}};
test('follow Main across switches, explicit profiles win, old configurations opt out',()=>{
 validateRouting(policy);assert.equal(routingProfile(policy,'p/other')?.main,'p/other');
 const explicit={...policy.profiles[0]!,main:'p/other',followMain:false};
 assert.equal(routingProfile({...policy,profiles:[...policy.profiles,explicit]},'p/other'),explicit);
 assert.equal(routingProfile({...policy,profiles:[explicit]},'p/third'),undefined);
});
test('overrides cannot introduce models, remove checks or retarget existing assignments',()=>{
 const plan=plannedRoute(policy,roles,'p/other')!;
 const next=withRouting(plan,{simple:'dispatcher',simpleWorker:'high',simpleValidator:'validator'})!;
 assert.equal(plan.planning?.simple,'none');assert.equal(next.planning?.simple,'dispatcher');assert.equal(chooseWorker('simple',next.overrides),'high');
 assert.ok(allowsPlan(next,withRouting(plan,next.overrides),'p/s'));assert.ok(!allowsPlan(next,plan,'p/s'));
 for(const value of [{endpoint:'bad'},{simpleWorker:'p/foreign'},{simpleValidator:'none'},{classifier:'foreign'}]) assert.throws(()=>routingOverrides(value));
});
test('plan projects future model and planner without leaking the assignment metadata',()=>{
 const plannedRouteData=plannedRoute(policy,roles,'p/main');
 const checkpoint=JSON.stringify({v:1,planner:{classification:'medium',observed:{model:'p/g'}},plan:[{role:'high',task:'Review'}],outcomes:[]});
 const view=dispatchPlanView({input:'Task',checkpoint,plannedRoute:plannedRouteData});assert.equal(view?.planner,'p/g');assert.equal(view?.steps[0]?.plannedModel,'p/s');assert.equal(view?.validator,'p/o');assert.doesNotMatch(JSON.stringify(view),/example.org/);
});
