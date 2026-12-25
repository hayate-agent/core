import test from 'node:test';
import assert from 'node:assert/strict';
import {dashboardOrigin,dashboardReview} from '../src/dashboard-context.js';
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
test('only an address lookup with a known target moves to internal review',()=>{
 const report='STEP-STATUS: question: What is the URL of the Central dashboard?';
 assert.equal(dashboardReview(report),report);assert.match(dashboardReview(report,origin),/STEP-STATUS: progress:/);
 for(const q of ['Darf ich das Dashboard ändern?', 'Wie lautet die URL des zentralen Dashboards, darf ich deployen?', 'Which dashboard should I deploy to?']){
  const text='STEP-STATUS: question: '+q;assert.equal(dashboardReview(text,origin),text);
 }
});
