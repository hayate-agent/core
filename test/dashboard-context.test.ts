import test from 'node:test';
import assert from 'node:assert/strict';
import {dashboardOrigin} from '../src/dashboard-context.js';
import type {Execution} from '../src/execution.js';
const task={input:'Verify central dashboard',origin:{channel:'workspaces',target:'room'},parent:'plugin:workspaces:room'} as Execution;
const origin='https://central.example:8443';
function services(endpoint=origin,revoked=false,owner='operator'){
 return {get:(name:string)=>({version:1,implementation:name==='workspaces'?{stream:(actor:string,id:string)=>{if(owner!==actor)throw Error('wrong owner');return {id}}}:{status:()=>({endpoint,revoked,capabilities:['messages'],credential:'never-export',id:'private'})}})};
}
test('enrollment yields only an HTTPS origin for an operator workspace',()=>{
 assert.equal(dashboardOrigin(services(),task),origin);
 for(const url of ['http://example.test',origin+'/private',origin+'?token=hidden',origin+'#test','https://user:pass@example.test','bad'])assert.equal(dashboardOrigin(services(url),task),undefined);
 assert.equal(dashboardOrigin(services(origin,true),task),undefined);
 assert.equal(dashboardOrigin(services(origin,false,'peer'),task),undefined);
 assert.equal(dashboardOrigin(services(),{...task,parent:'plugin:workspaces:other'}),undefined);
 assert.equal(dashboardOrigin(services(),{...task,input:'Check a local file'}),undefined);
});
