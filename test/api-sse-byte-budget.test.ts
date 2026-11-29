import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { ApiChannel } from '../src/api/server.js';

class Response extends EventEmitter {
  writableEnded=false; blocked=false; destroyed=false;
  writes:string[]=[];
  writeHead() {}
  write(s:string) { this.writes.push(s); return !this.blocked; }
  end() { this.writableEnded=true; }
  destroy() { this.destroyed=true; this.emit('close'); }
}
const event=(text:string)=>({seq:0,data:{event:'message.delta',delta:text}});
const bytes=(text:string)=>Buffer.byteLength(`id: 0\ndata: ${JSON.stringify({...event(text).data,seq:0})}\n\n`);
function setup(t:any,limit:number) {
  let listener!:(e:any)=>void;
  const res=new Response();
  const api=new ApiChannel({key:'test',agent:'test',maxSseBufferBytes:limit,cancel:async()=>false,models:async()=>[],
    runs:{get:()=>({run_id:'r'}),subscribe:(_id:string,_seq:number,cb:any)=>{listener=cb;return {replay:[],closed:false,unsubscribe:()=>{}};}} as any});
  (api as any).events({headers:{}},res,new URL('http://local/'),'r');
  t.after(()=>res.emit('close'));
  res.blocked=true;listener(event('initial')); // One frame accepted by the socket, then backpressure.
  return {res,send:(s:string)=>listener(event(s))};
}
for(const text of ['ascii','界'.repeat(30),'🙂'.repeat(30)]) {
  test(`exact UTF-8 byte limit allows ${text.slice(0,5)}`,t=>{
    const {res,send}=setup(t,bytes(text));send(text);assert.equal(res.destroyed,false);
  });
  test(`one byte over limit disconnects ${text.slice(0,5)}`,t=>{
    const {res,send}=setup(t,bytes(text)-1);send(text);assert.equal(res.destroyed,true);
  });
}
test('drain removes full UTF-8 charge before later backpressure',t=>{
  const text='界'.repeat(30);const {res,send}=setup(t,bytes(text));
  send(text);res.blocked=false;res.emit('drain');
  res.blocked=true;send('second block');send(text);assert.equal(res.destroyed,false);
  send('x');assert.equal(res.destroyed,true);
});
test('one oversized frame is allowed while socket accepts writes',t=>{
  const {res,send}=setup(t,1);res.blocked=false;res.emit('drain');
  send('🙂'.repeat(1000));assert.equal(res.destroyed,false);
});
