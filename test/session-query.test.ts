import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { LocalSessionHistory } from "../src/session-history.js";
import { PluginHost } from "../src/plugins.js";
import { sessionQueryHost } from "../src/session-query-host.js";
import { workflowTools } from "../src/workflow-tools.js";
import { essentialPluginTools } from "../src/local-context.js";
import { PiRuntime } from "../src/runtime/pi.js";
import { migrateSingleOperatorHistory, reserveHistoryDirectory, validateSingleOperatorHistory } from "../src/history-ownership.js";
import { defaultConfig } from "../src/config.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function history(id: string, text = "permission denied") {
 return [
  {type:"session",id,version:3,timestamp:"2026-01-01T00:00:00Z",cwd:"/not-authority"},
  {type:"message",id:"u",parentId:null,timestamp:"2026-01-01T00:00:01Z",message:{role:"user",content:"Deploy task"}},
  {type:"message",id:"abandoned",parentId:"u",message:{role:"assistant",content:[{type:"text",text:"ABANDONED"}]}},
  {type:"message",id:"a",parentId:"u",timestamp:"2026-01-01T00:00:02Z",message:{role:"assistant",content:[{type:"thinking",thinking:"PRIVATE_REASONING"},{type:"toolCall",id:"call",name:"bash",arguments:{command:"deploy"}}]}},
  {type:"message",id:"r",parentId:"a",timestamp:"2026-01-01T00:00:03Z",message:{role:"toolResult",toolCallId:"call",toolName:"bash",isError:true,content:[{type:"text",text}]}},
 ];
}
async function fixture(t: any) {
 const home=await mkdtemp(path.join(os.tmpdir(),"hayate-query-"));t.after(()=>rm(home,{recursive:true,force:true}));
 async function put(key: string, n: number, text?: string) {
  await mkdir(path.join(home,"sessions",key),{recursive:true});
  await writeFile(path.join(home,"sessions",key,".hayate-history-owner.json"),JSON.stringify({version:1,key}));
  const file=path.join(home,"sessions",key,`${n}.jsonl`);
  await writeFile(file,history(uuid(n),text).map(x=>JSON.stringify(x)).join("\n")+"\n");return file;
 }
 return {home,put};
}
async function plugin(home: string,t: any) {
 const host=new PluginHost();await host.load([],{home,agent:"fixture",cwd:home},[],[],[await sessionQueryHost(new LocalSessionHistory(home))]);
 t.after(()=>host.stop());return host.tools.get("plugin_session_query")!;
}

test("real JSONL branches normalize calls, results and provenance without reasoning",async t=>{
 const {home,put}=await fixture(t);const file=await put("conversation",1);const before=await readFile(file,"utf8");
 const s=await new LocalSessionHistory(home).snapshot("conversation");
 assert.equal(s.sessions.length,1);assert.equal(s.tool_calls.length,1);assert.equal(s.tool_results[0].is_error,1);
 assert.deepEqual(s.events.map(x=>x.event_id),["u","a","r"]);
 assert.doesNotMatch(JSON.stringify(s),/PRIVATE_REASONING|ABANDONED/);assert.match(s.sessions[0].source_revision,/^[a-f0-9]{64}$/);
 assert.equal(await readFile(file,"utf8"),before);assert.equal(s.coverage.complete,false);
});

test("configured plugin executes SQL aggregates, FTS and event neighbors against real files",async t=>{
 const {home,put}=await fixture(t);await put("conversation",1);await put("conversation",2);await put("other",3,"OTHER_PRIVATE");
 const tool=await plugin(home,t);const invoke=async(input: any)=>JSON.parse(await tool.execute(input,{sessionKey:"conversation"}));
 const schema=await invoke({op:"schema"});assert.equal(schema.ok,true);assert.ok(schema.tables.tool_calls);
 const sql=await invoke({op:"sql",sql:"SELECT c.tool_name,count(*) AS failures FROM tool_calls c JOIN tool_results r USING(session_id,call_id) WHERE r.is_error=? GROUP BY c.tool_name",params:[1]});
 assert.equal(sql.ok,true);assert.deepEqual(sql.rows,[{tool_name:"bash",failures:2}]);
 const found=await invoke({op:"search",search:'"permission denied"'});assert.equal(found.rows.length,2);
 const read=await invoke({op:"read",sessionId:found.rows[0].session_id,eventId:"r"});assert.equal(read.rows.length,5);
 assert.doesNotMatch(JSON.stringify(found),/OTHER_PRIVATE/);
 const status=await invoke({op:"status"});assert.ok(status.indexBytes>0);assert.equal(status.coverage.complete,true);
});

test("SQL sandbox blocks side effects, catalog, files, recursion and expensive queries",async t=>{
 const {home,put}=await fixture(t);await put("conversation",1);const tool=await plugin(home,t);
 for(const sql of ["DELETE FROM events","PRAGMA database_list","ATTACH DATABASE '/tmp/a' AS a","SELECT * FROM sqlite_master","SELECT load_extension('/tmp/a')","SELECT readfile('/etc/passwd')","SELECT randomblob(10000000)","SELECT 1; SELECT 2","WITH RECURSIVE x(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM x) SELECT * FROM x","SELECT count(*) FROM "+Array.from({length:15},(_,i)=>`events e${i}`).join(",")]) {
  const result=JSON.parse(await tool.execute({op:"sql",sql},{sessionKey:"conversation"}));assert.equal(result.ok,false,sql);
 }
 const ok=JSON.parse(await tool.execute({op:"sql",sql:"WITH x AS (SELECT * FROM events) SELECT count(*) AS n FROM x"},{sessionKey:"conversation"}));
 assert.equal(ok.ok,true);assert.equal(ok.rows[0].n,5,"all branches and thinking are indexed");
});

test("only authoritative local catalog enables cross-conversation workspace history",async t=>{
 const {home,put}=await fixture(t);const workspace=home,prefix=`local-${createHash("sha256").update(workspace).digest("hex").slice(0,24)}-`;
 await mkdir(path.join(home,"local-sessions"));
 const keys=[1,2].map(n=>prefix+uuid(n));
 for(const [i,key] of keys.entries()) {await writeFile(path.join(home,"local-sessions",key+".json"),JSON.stringify({id:uuid(i+1),key,workspace}));await put(key,i+1);}
 await put("remote",3,"REMOTE_PRIVATE");const source=new LocalSessionHistory(home);
 const snapshot=await source.snapshot(keys[0]);assert.equal(snapshot.scope,"local-workspace");assert.equal(snapshot.sessions.length,2);assert.doesNotMatch(JSON.stringify(snapshot),/REMOTE_PRIVATE/);
 const ordinary=await source.snapshot("remote");assert.equal(ordinary.scope,"conversation");assert.equal(ordinary.sessions.length,1);
});

test("partial JSONL tail, bounded windows, deletions and unsafe sources are explicit",async t=>{
 const {home,put}=await fixture(t);const file=await put("conversation",1);await put("conversation",2);
 const source=new LocalSessionHistory(home);let s=await source.snapshot("conversation",{sessionLimit:1});
 assert.equal(s.sessions.length,1);assert.equal(s.coverage.nextSessionOffset,1);
 await writeFile(file,(await readFile(file,"utf8"))+"{unfinished");s=await source.snapshot("conversation");assert.ok(s.coverage.reasons.includes("pending_jsonl_tail"));
 await rm(file);s=await source.snapshot("conversation");assert.equal(s.sessions.length,1,"no stale cached source");
 await symlink(path.join(home,"sessions","conversation"),path.join(home,"sessions","unsafe"));
 // In-home alias must not grant an unrelated conversation access.
 const unsafe=await source.snapshot("unsafe");assert.equal(unsafe.sessions.length,0);
 const collision=await source.snapshot("conversation/../other");assert.equal(collision.sessions.length,0);
});

test("native ownership marker is required for lossy remote keys and protects collisions",async t=>{
 const {home,put}=await fixture(t);await put("matrix_room",1);
 const source=new LocalSessionHistory(home);
 assert.equal((await source.snapshot("matrix:room")).sessions.length,0);
 await writeFile(path.join(home,"sessions","matrix_room",".hayate-history-owner.json"),JSON.stringify({version:1,key:"matrix:room"}));
 assert.equal((await source.snapshot("matrix:room")).sessions.length,1);
 assert.equal((await source.snapshot("matrix_room")).sessions.length,0);
});

test("real runtime rejects a lossy-key writer collision before foreign history can enter the owned directory",async t=>{
 const {home}=await fixture(t);
 const runtime = new PiRuntime({cwd:home,sessionsDir:path.join(home,"sessions"),skillPaths:[],personaSections:async()=>[],approvals:{mode:"off",tools:[]}});
 const first=await runtime.open("matrix:room");await first.dispose();
 await assert.rejects(runtime.open("matrix_room"),/belongs to another conversation/);
 const again=await runtime.open("matrix:room");await again.dispose();
});

test("concurrent lossy-key aliases cannot both acquire a new native history directory",async t=>{
 const {home}=await fixture(t);
 const runtime = new PiRuntime({cwd:home,sessionsDir:path.join(home,"sessions"),skillPaths:[],personaSections:async()=>[],approvals:{mode:"off",tools:[]}});
 const results=await Promise.allSettled([runtime.open("matrix:race"),runtime.open("matrix_race")]);
 assert.ok(results.filter(r=>r.status==="fulfilled").length<=1);
 for(const r of results) if(r.status==="fulfilled") await r.value.dispose();
});

test("bounded native catalog retains newest filenames before windowing",async t=>{
 const {home,put}=await fixture(t);await put("conversation",1);
 const dir=path.join(home,"sessions","conversation");
 await Promise.all(Array.from({length:1001},(_,i)=>writeFile(path.join(dir,`${String(i+10).padStart(6,"0")}.jsonl`),history(uuid(i+10)).map(x=>JSON.stringify(x)).join("\n")+"\n")));
 const newest=path.join(dir,"zz-newest.jsonl");await writeFile(newest,history(uuid(5000),"NEWEST").map(x=>JSON.stringify(x)).join("\n")+"\n");
 const s=await new LocalSessionHistory(home).snapshot("conversation",{sessionLimit:1});
 assert.ok(s.events.some(e=>e.text==="NEWEST"));assert.ok(s.coverage.reasons.includes("source_catalog_limit"));
});

test("external provider reads are scoped and authoritative",async t=>{
 const {home}=await fixture(t);let loads=0;
 const provider:any={list:async(key:string)=>[{id:uuid(1),key,title:"Provider",format:"pi-session-v1",updated:"now",revision:1}],load:async()=>{loads++;return {id:uuid(1),key:"conversation",title:"Provider",format:"pi-session-v1",entries:history(uuid(1)),updated:"now"};}};
 const source=new LocalSessionHistory(home,()=>provider);
 assert.equal((await source.snapshot("conversation")).events.length,3);assert.equal(loads,1);
 assert.equal((await source.snapshot("other")).sessions.length,0);
});

test("source and output bounds remain visible and pre-aborted calls do not run",async t=>{
 const {home,put}=await fixture(t);await put("conversation",1,"x".repeat(4000));
 const tool=await plugin(home,t);
 const res=JSON.parse(await tool.execute({op:"sql",sql:"SELECT a.text FROM events a,events b,events c,events d,events e"},{sessionKey:"conversation"}));
 assert.equal(res.ok,true);assert.equal(res.truncated,true);assert.ok(Buffer.byteLength(JSON.stringify(res))<30000);assert.equal(res.coverage.complete,true);
 const full=JSON.parse(await tool.execute({op:"sql",sql:"SELECT max(chars) AS n FROM events"},{sessionKey:"conversation"}));assert.equal(full.rows[0].n,4000,"full text, no excerpt");
 const controller=new AbortController();controller.abort();
 const aborted=JSON.parse(await tool.execute({op:"status"},{sessionKey:"conversation",signal:controller.signal}));assert.equal(aborted.ok,false);
});

test("explicit single-operator migration enables earlier conversations without rewriting originals",async t=>{
 const {home,put}=await fixture(t);const original=await put("older",1,"PREVIOUS_APPROACH");await put("current",2);
 await rm(path.join(home,"sessions","older",".hayate-history-owner.json"));
 const before=await readFile(original,"utf8"), identity={agent:"fixture",operator:"karsten"};
 const source=new LocalSessionHistory(home,undefined,identity);
 assert.equal((await source.snapshot("current")).sessions.length,0,"no implicit legacy adoption");
 const migration=await migrateSingleOperatorHistory(path.join(home,"sessions"),identity);
 assert.deepEqual(migration,{adopted:2,conflicts:0});
 const snapshot=await source.snapshot("current");assert.equal(snapshot.scope,"agent-operator");assert.equal(snapshot.sessions.length,2);
 assert.ok(snapshot.events.some(row=>row.text==="PREVIOUS_APPROACH"));assert.equal(await readFile(original,"utf8"),before);
 assert.deepEqual(await migrateSingleOperatorHistory(path.join(home,"sessions"),identity),{adopted:0,conflicts:0});
 const host=new PluginHost();await host.load([],{home,agent:"fixture",cwd:home},[],[],[await sessionQueryHost(source)]);t.after(()=>host.stop());
 const tool=host.tools.get("plugin_session_query")!;
 const found=JSON.parse(await tool.execute({op:"search",search:"PREVIOUS_APPROACH"},{sessionKey:"current"}));
 assert.equal(found.ok,true);assert.equal(found.rows.length,1);
 const read=JSON.parse(await tool.execute({op:"read",sessionId:found.rows[0].session_id,eventId:"r"},{sessionKey:"current"}));
 assert.equal(read.ok,true);assert.ok(read.rows.some((row:any)=>row.text==="PREVIOUS_APPROACH"));
 const sql=JSON.parse(await tool.execute({op:"sql",sql:"SELECT count(*) AS n FROM sessions"},{sessionKey:"current"}));
 assert.equal(sql.ok,true);assert.equal(sql.rows[0].n,2);
});

test("operator grants exclude unknown, conflicting, other-agent and aliased stores; revocations are fresh",async t=>{
 const {home,put}=await fixture(t);const root=path.join(home,"sessions"),identity={agent:"fixture",operator:"one"};
 await put("current",1);await migrateSingleOperatorHistory(root,identity);
 await put("foreign",2,"OTHER_OPERATOR_PRIVATE");await reserveHistoryDirectory(root,"two",{agent:"fixture",operator:"two"});await put("two",3,"TWO_PRIVATE");
 await reserveHistoryDirectory(root,"agent",{agent:"different",operator:"one"});await put("agent",4,"OTHER_AGENT_PRIVATE");
 await symlink(path.join(root,"current"),path.join(root,"alias"));
 const source=new LocalSessionHistory(home,undefined,identity);let snapshot=await source.snapshot("current");
 assert.equal(snapshot.sessions.length,1);assert.doesNotMatch(JSON.stringify(snapshot),/OTHER_OPERATOR_PRIVATE|TWO_PRIVATE|OTHER_AGENT_PRIVATE/);
 assert.ok(snapshot.coverage.reasons.includes("operator_identity_unproven"));
 assert.equal((await source.snapshot("two")).sessions.length,0);
 assert.equal((await new LocalSessionHistory(home).snapshot("two")).sessions.length,0,"removing policy cannot bypass persisted identity");
 assert.equal((await source.snapshot("alias")).sessions.length,0);
 assert.equal((await migrateSingleOperatorHistory(root,identity)).conflicts,2,"never overwrite another identity");
 await assert.rejects(reserveHistoryDirectory(root,"two",identity),/identity conflict/);
 await assert.rejects(reserveHistoryDirectory(root,"two"),/identity conflict/);
 await rm(path.join(root,"current",".hayate-history-operator.json"));
 snapshot=await source.snapshot("current");assert.equal(snapshot.sessions.length,0,"removed grants are not cached");
});

test("worker admission reserves native and operator provenance before first JSONL and resume",async t=>{
 const {home}=await fixture(t),identity={agent:"fixture",operator:"karsten"},key="dispatch:execution:token";
 const runtime=new PiRuntime({cwd:home,sessionsDir:path.join(home,"sessions"),historyOperator:identity,skillPaths:[],personaSections:async()=>[],approvals:{mode:"off",tools:[]}});
 await runtime.prepareWorkerEvidence(key,{executionId:"execution",task:"test"});
 const owner=JSON.parse(await readFile(path.join(home,"sessions","dispatch_execution_token",".hayate-history-owner.json"),"utf8"));
 assert.equal(owner.key,key);
 const source=new LocalSessionHistory(home,undefined,identity);
 assert.equal((await source.snapshot(key)).sessions.length,1);
 const session=await runtime.open(key);await session.dispose();
 await assert.rejects(runtime.open("dispatch_execution_token"),/belongs to another conversation/);
});

test("operator-policy normal and preparation writers reject unadopted legacy JSONL",async t=>{
 const {home,put}=await fixture(t),identity={agent:"fixture",operator:"karsten"};
 await put("legacy",1);await put("dispatch_execution_token",2);
 const runtime=new PiRuntime({cwd:home,sessionsDir:path.join(home,"sessions"),historyOperator:identity,skillPaths:[],personaSections:async()=>[],approvals:{mode:"off",tools:[]}});
 await assert.rejects(runtime.open("legacy"),/explicit migration required/);
 await rm(path.join(home,"sessions","dispatch_execution_token",".hayate-history-owner.json"));
 await assert.rejects(runtime.prepareWorkerEvidence("dispatch:execution:token",{executionId:"execution",task:"test"}),/explicit migration required/);
 const prepared=path.join(home,"sessions","dispatch_execution_token","2.jsonl");
 await writeFile(prepared,(await readFile(prepared,"utf8")).replace('"cwd":"/not-authority"',`"cwd":${JSON.stringify(home)}`));
 await migrateSingleOperatorHistory(path.join(home,"sessions"),identity,["dispatch:execution:token"]);
 const session=await runtime.open("legacy");await session.dispose();
 await runtime.prepareWorkerEvidence("dispatch:execution:token",{executionId:"execution",task:"test"});
});

test("adopted operator provenance does not let lossy aliases resume ownerless legacy history",async t=>{
 const {home,put}=await fixture(t),identity={agent:"fixture",operator:"karsten"},root=path.join(home,"sessions");
 await put("matrix_room",1);await rm(path.join(root,"matrix_room",".hayate-history-owner.json"));
 await migrateSingleOperatorHistory(root,identity);
 const runtime=new PiRuntime({cwd:home,sessionsDir:root,historyOperator:identity,skillPaths:[],personaSections:async()=>[],approvals:{mode:"off",tools:[]}});
 for(const key of ["matrix:room","matrix_room"]) await assert.rejects(runtime.open(key),/conversation reconciliation required/);
 await assert.rejects(migrateSingleOperatorHistory(root,identity,["matrix:room","matrix_room"]),/Ambiguous/);
 await migrateSingleOperatorHistory(root,identity,["matrix:room"]);
 await assert.rejects(runtime.open("matrix_room"),/belongs to another conversation/);
 const session=await runtime.open("matrix:room");await session.dispose();
});

test("operator policy fails closed for a provider without an operator catalog",async t=>{
 const {home}=await fixture(t);let loads=0;
 const provider:any={list:async()=>{loads++;return[];}};
 const snapshot=await new LocalSessionHistory(home,()=>provider,{agent:"fixture",operator:"one"}).snapshot("conversation");
 assert.equal(loads,0);assert.equal(snapshot.sessions.length,0);
 assert.ok(snapshot.coverage.reasons.includes("provider_operator_catalog_unavailable"));
});

test("single-operator policy requires explicit identity and validated startup fields",()=>{
 assert.equal(defaultConfig().singleOperatorHistory,undefined);
 for(const value of [null,{},[],{operator:""},{operator:"x",migrateLegacy:"yes"},{operator:"x",scope:"all"}]) assert.throws(()=>validateSingleOperatorHistory(value),/Invalid singleOperatorHistory/);
 assert.deepEqual(defaultConfig({singleOperatorHistory:{operator:"karsten",migrateLegacy:true}}).singleOperatorHistory,{operator:"karsten",migrateLegacy:true});
});

test("tool remains eager and reachable under nonempty workflow selection; no-tools preserved",()=>{
 assert.ok(essentialPluginTools.has("plugin_session_query"));assert.ok(workflowTools(["read"],false,false)?.includes("plugin_session_query"));
 assert.deepEqual(workflowTools([],false,false),[]);
});
