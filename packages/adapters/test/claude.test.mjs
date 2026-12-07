import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ClaudeBridge, createClaudePermissionChannel } from '../src/index.ts';
function fixture(t, options={}) {
 let wake; let closed=false; let clock=0; let index=0; const queue=[]; const events=[];
 const finish=()=>{closed=true;wake?.();};t.after(finish);
 const push=m=>{queue.push({session_id:'native-session',...m});wake?.();};
 const bridge=new ClaudeBridge({sendPrompt(){},exit:Promise.resolve({code:0,signal:null,spawnFailed:false}),async terminate(){finish();},messages:(async function*(){while(!closed){if(!queue.length)await new Promise(r=>wake=r);while(queue.length)yield queue.shift();}})()},
 {scope:{hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'},cwd:'/work',approvalWaitMs:1000,now:()=>clock,newId:()=>`request-${++index}`,allowPath:p=>p==='/work/file',emit:e=>events.push(e),...options},'native-session');
 const permission={tool_name:'Write',tool_use_id:'tool-1',input:{file_path:'/work/file',content:'original'}};
 const response=()=>({protocolVersion:1,scope:events.find(e=>e.type==='approval.requested').request.scope,responseId:'answer',expectedRevision:1,decision:'allow'});
 const flush=()=>new Promise(r=>setImmediate(r));
 return {bridge,events,push,permission,response,flush,finish,setTime:n=>clock=n};
}
test('Claude delivery retains original input and waits for matched native tool evidence',async t=>{
 const f=fixture(t);await f.bridge.start('test');const pending=f.bridge.requestPermission(f.permission);f.permission.input.content='changed';
 assert.equal(await f.bridge.respond(f.response()),'unknown');assert.equal((await pending).updatedInput.content,'original');
 assert.ok(!f.events.some(e=>e.type==='approval.evidence'));
 f.push({type:'user',message:{content:[{type:'tool_result',tool_use_id:'other',is_error:false}]}});await f.flush();assert.ok(!f.events.some(e=>e.type==='approval.evidence'));
 f.push({type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool-1',is_error:false}]}});await f.flush();assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,1);
});
test('Claude wrong scope, repeated decisions and expired decisions cannot release permission',async t=>{
 const f=fixture(t);await f.bridge.start('test');const pending=f.bridge.requestPermission(f.permission);const response=f.response();
 await assert.rejects(f.bridge.respond({...response,scope:{...response.scope,attemptId:'other'}}));
 f.setTime(1000);await assert.rejects(f.bridge.respond(response));f.setTime(0);await f.bridge.respond(response);await pending;
 await assert.rejects(f.bridge.respond(response));
});
test('Claude duplicate native invocation is denied and fails observation instead of requesting twice',async t=>{
 const f=fixture(t);await f.bridge.start('test');void f.bridge.requestPermission(f.permission);
 assert.equal((await f.bridge.requestPermission(f.permission)).behavior,'deny');await assert.rejects(f.bridge.done);
 assert.equal(f.events.filter(e=>e.type==='approval.requested').length,1);
});
test('Claude malformed permission is denied without approval',async t=>{
 const f=fixture(t);await f.bridge.start('test');assert.equal((await f.bridge.requestPermission({tool_name:'Write',input:{}})).behavior,'deny');await assert.rejects(f.bridge.done);
 assert.ok(!f.events.some(e=>e.type==='approval.requested'));
});
test('Claude mismatched Session cannot supply applied evidence',async t=>{
 const f=fixture(t);await f.bridge.start('test');const pending=f.bridge.requestPermission(f.permission);await f.bridge.respond(f.response());await pending;
 f.push({type:'user',session_id:'other',message:{content:[{type:'tool_result',tool_use_id:'tool-1',is_error:false}]}});
 await assert.rejects(f.bridge.done);assert.ok(!f.events.some(e=>e.type==='approval.evidence'));
});
test('Claude interruption denies pending permission and confirms exit separately',async t=>{
 const f=fixture(t);await f.bridge.start('test');const pending=f.bridge.requestPermission(f.permission);
 await f.bridge.interrupt();assert.equal((await pending).behavior,'deny');await f.bridge.done;
 assert.ok(f.events.some(e=>e.type==='execution.ended'&&e.status==='interrupted'));
});
test('permission channel requires the per-host credential and cleans it up',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'fleet-permission-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));let calls=0;
 const channel=await createClaudePermissionChannel(dir,1000,async()=>{calls++;return {behavior:'deny',message:'test'};});t.after(()=>channel.close());
 const config=JSON.parse(readFileSync(join(dir,'claude-permission.json'),'utf8'));
 assert.equal((await fetch(config.endpoint,{method:'POST',body:'{}'})).status,403);assert.equal(calls,0);
 const reply=await fetch(config.endpoint,{method:'POST',headers:{authorization:`Bearer ${config.token}`},body:'{}'});
 assert.equal(reply.status,200);assert.equal((await reply.json()).behavior,'deny');assert.equal(calls,1);
});

test('Claude reader is unavailable before start and after cancellation; unknown permissions remain denied',async t=>{
 const f=fixture(t,{readSkill:()=> 'attachment'});
 assert.throws(()=>f.bridge.readSkill({path:'file'}));await f.bridge.start('read');
 assert.equal(f.bridge.readSkill({path:'file'}),'attachment');await f.bridge.interrupt();
 assert.throws(()=>f.bridge.readSkill({path:'file'}));await f.bridge.done;
});

test('Claude explicit resume uses an exact Session ID and keeps the permission bridge instead of latest/fork/new Session',()=>{
 const id='11111111-2222-3333-4444-555555555555',args=ClaudeBridge.args(id,'settings','mcp',true,true);
 assert.equal(args[args.indexOf('--resume')+1],id);for(const flag of ['--session-id','--continue','--fork-session','--dangerously-skip-permissions'])assert.ok(!args.includes(flag));
 assert.equal(args[args.indexOf('--tools')+1],'Write');assert.equal(args[args.indexOf('--permission-prompt-tool')+1],'mcp__fleet_permission__approve');assert.ok(args.includes('--strict-mcp-config'));assert.ok(args.includes('mcp__fleet_permission__read_skill'));
 for(const value of ['latest','/tmp/session.jsonl','../id','--continue',''])assert.throws(()=>ClaudeBridge.args(value,'settings','mcp',false,true));
});
test('Claude resumed stream must retain the explicitly bound Session',async t=>{
 const f=fixture(t,{resume:{priorAttemptId:'prior',nativeSessionId:'native-session'}});await f.bridge.start('continue');
 f.push({type:'system',subtype:'init',session_id:'new-session'});await assert.rejects(f.bridge.done);assert.ok(!f.events.some(e=>e.type==='session.bound'));
});
for(const [error,subtype,denials,eligible] of [['server_error','error_during_execution',[],true],['overloaded','error_during_execution',[],true],['rate_limit','error_during_execution',[],false],['billing_error','error_during_execution',[],false],['authentication_failed','error_during_execution',[],false],['server_error','error_max_budget_usd',[],false],['server_error','error_during_execution',[{}],false],[undefined,'error_during_execution',[],false]])test(`Claude terminal provider classification ${JSON.stringify([error,subtype,denials])}`,async t=>{
 const f=fixture(t);await f.bridge.start('test');f.push({type:'assistant',error,message:{content:[{type:'text',text:'server unavailable retry now'}]}});
 f.push({type:'result',subtype,is_error:true,permission_denials:denials});f.finish();await f.bridge.done;
 assert.equal(f.events.find(e=>e.type==='execution.ended').failure,eligible?'provider_unavailable':undefined);
});
test('Claude clears earlier provider failure when later assistant output gives no terminal error',async t=>{
 const f=fixture(t);await f.bridge.start('test');for(const error of ['server_error',undefined])f.push({type:'assistant',error,message:{content:[]}});
 f.push({type:'result',subtype:'error_during_execution',is_error:true,permission_denials:[]});f.finish();await f.bridge.done;
 assert.equal(f.events.find(e=>e.type==='execution.ended').failure,undefined);
});

const development={toolProfile:'workspace_development_v1',allowCommand:(_command,cwd)=>cwd==='/work',allowReadPath:path=>path==='/work/file'};
const bash={tool_name:'Bash',tool_use_id:'bash-1',input:{command:'pnpm test',description:'Run tests',timeout:1000}};
const announce=(f,call)=>f.push({type:'assistant',message:{content:[{type:'tool_use',id:call.tool_use_id,name:call.tool_name,input:structuredClone(call.input)}]}});
const result=(f,call,is_error=false,metadata)=>f.push({type:'user',...(metadata?{tool_use_result:metadata}:{}),message:{content:[{type:'tool_result',tool_use_id:call.tool_use_id,is_error,content:'Exit code 42\n'+'x'.repeat(20000)}]}});
test('Claude development tools use frozen exact inputs across either stream/MCP ordering',async t=>{
 for(const order of ['stream-first','permission-first']){
  const f=fixture(t,development);await f.bridge.start('test');const call=structuredClone(bash);
  if(order==='stream-first'){announce(f,call);await f.flush();}
  const decision=f.bridge.requestPermission(call);if(order==='permission-first'){announce(f,call);await f.flush();}
  const request=f.events.find(e=>e.type==='approval.requested').request;
  assert.equal(request.command,'pnpm test');assert.equal(request.cwd,'/work');assert.ok(Object.isFrozen(request));
  call.input.command='changed';await f.bridge.respond(f.response());assert.deepEqual((await decision).updatedInput,bash.input);
  result(f,bash,true,{stdout:'',stderr:'failed tests',interrupted:false});await f.flush();
  const finished=f.events.find(e=>e.type==='tool.finished');assert.equal(finished.status,'failed');assert.equal(finished.exitCode,null);
  assert.equal(finished.output.length,16384);assert.equal(finished.outputTruncated,true);assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,1);
  assert.equal(f.events.filter(e=>e.type==='tool.started').length,1);
 }
});
test('Claude Read stays local and Edit uses shared file approval without exposing source text',async t=>{
 const f=fixture(t,development);await f.bridge.start('test');
 const read={tool_name:'Read',tool_use_id:'read',input:{file_path:'/work/file',offset:1,limit:20}};announce(f,read);await f.flush();
 assert.equal((await f.bridge.requestPermission(read)).behavior,'allow');result(f,read);await f.flush();assert.equal(f.events.filter(e=>e.type==='approval.requested').length,0);
 const edit={tool_name:'Edit',tool_use_id:'edit',input:{file_path:'/work/file',old_string:'PRIVATE_OLD',new_string:'PRIVATE_NEW',replace_all:false}};
 announce(f,edit);await f.flush();const decision=f.bridge.requestPermission(edit);assert.equal(f.events.find(e=>e.type==='approval.requested').request.interactionKind,'file_write');
 await f.bridge.respond(f.response());assert.deepEqual((await decision).updatedInput,edit.input);result(f,edit);await f.flush();
 assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,1);assert.doesNotMatch(JSON.stringify(f.events),/PRIVATE_OLD|PRIVATE_NEW/);
});
test('Claude unsupported inputs cannot reach approval or release permissions',async t=>{
 for(const [name,input] of [['Bash',{command:'x',run_in_background:true}],['Bash',{command:'x',dangerouslyDisableSandbox:true}],['Bash',{command:'x',env:{SECRET:'secret'}}],['Bash',{command:'x',timeout:600001}],['Bash',{command:'x',description:null}],['Read',{file_path:'/outside'}],['Read',{file_path:'/work/file',offset:0}],['Edit',{file_path:'/work/file',old_string:'a',new_string:'b',replace_all:'yes'}],['Write',{file_path:'/work/file',content:'c',unrecognized:true}],['PowerShell',{command:'x'}]]){
  const f=fixture(t,development);await f.bridge.start('test');const reply=await f.bridge.requestPermission({tool_name:name,tool_use_id:'input',input});
  assert.equal(reply.behavior,'deny');await assert.rejects(f.bridge.done);assert.equal(f.events.filter(e=>e.type==='approval.requested').length,0);
 }
});
test('Claude rejects changed input, duplicate streams/results and unbound result evidence',async t=>{
 for(const scenario of ['changed-input','duplicate-stream','duplicate-result','unknown-result','wrong-session']){
  const f=fixture(t,development);await f.bridge.start('test');announce(f,bash);await f.flush();
  if(scenario==='changed-input')assert.equal((await f.bridge.requestPermission({...bash,input:{command:'different'}})).behavior,'deny');
  if(scenario==='duplicate-stream')announce(f,bash);
  if(scenario==='duplicate-result'){result(f,bash);result(f,bash);}
  if(scenario==='unknown-result')result(f,{tool_use_id:'unknown'});
  if(scenario==='wrong-session')f.push({type:'user',session_id:'other',message:{content:[{type:'tool_result',tool_use_id:'bash-1',is_error:false}]}});
  await assert.rejects(f.bridge.done);assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,0);
 }
});
test('Claude approval rechecks local policy, expiry, scope and shutdown',async t=>{
 for(const scenario of ['policy','expiry','scope','interrupt']){
  let allowed=true;const f=fixture(t,{...development,allowCommand:()=>allowed});await f.bridge.start('test');void f.bridge.requestPermission(bash);const response=f.response();
  if(scenario==='policy')allowed=false;if(scenario==='expiry')f.setTime(1000);if(scenario==='scope')response.scope={...response.scope,attemptId:'old'};if(scenario==='interrupt')await f.bridge.interrupt();
  await assert.rejects(f.bridge.respond(response));
 }
});
test('Claude background, interrupted or unconfirmed Bash completion cannot become successful or auto-recoverable',async t=>{
 for(const metadata of [undefined,{stdout:'',stderr:'',interrupted:true},{stdout:'',stderr:'',interrupted:false,backgroundTaskId:'background'},{stdout:'',stderr:'',interrupted:false,timedOutAfterMs:1000}]){
  const f=fixture(t,development);await f.bridge.start('test');announce(f,bash);await f.flush();
  const permission=f.bridge.requestPermission(bash);await f.bridge.respond(f.response());await permission;result(f,bash,false,metadata);
  f.push({type:'assistant',error:'server_error',message:{content:[]}});f.push({type:'result',subtype:'error_during_execution',is_error:true,permission_denials:[]});f.finish();await f.bridge.done;
  const end=f.events.find(e=>e.type==='execution.ended');assert.equal(end.status,'failed');assert.equal(end.failure,undefined);
 }
});
test('Claude development launch requests sandbox enforcement and keeps default permissions and private helper',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'fleet development settings '));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const channel=await createClaudePermissionChannel(dir,1000,async()=>({behavior:'deny',message:'fixture'}),undefined,'workspace_development_v1');t.after(()=>channel.close());
 const settings=JSON.parse(readFileSync(channel.settings,'utf8'));
 assert.equal(settings.sandbox.enabled,true);assert.equal(settings.sandbox.failIfUnavailable,true);
 assert.equal(settings.sandbox.allowUnsandboxedCommands,false);assert.equal(settings.sandbox.autoAllowBashIfSandboxed,false);
 assert.deepEqual(settings.permissions.ask,['Read','Write','Edit','Bash']);
 const args=ClaudeBridge.args('session',channel.settings,channel.mcpConfig,false,false,'workspace_development_v1');
 assert.equal(args[args.indexOf('--tools')+1],'Read,Edit,Write,Bash');assert.equal(args[args.indexOf('--permission-mode')+1],'default');assert.ok(!args.includes('--dangerously-skip-permissions'));
 assert.throws(()=>fixture(t,{toolProfile:'workspace_development_v1'}),/development_policy_required/);
});

test('Claude development refuses successful tools that bypass the permission callback',async t=>{
 for(const call of [bash,
  {tool_name:'Read',tool_use_id:'read',input:{file_path:'/work/file'}},
  {tool_name:'Write',tool_use_id:'write',input:{file_path:'/work/file',content:'data'}},
  {tool_name:'Edit',tool_use_id:'edit',input:{file_path:'/work/file',old_string:'a',new_string:'b'}}]){
  const f=fixture(t,development);await f.bridge.start('test');announce(f,call);await f.flush();
  result(f,call,false,{stdout:'ok',stderr:'',interrupted:false});
  await assert.rejects(f.bridge.done,/native_protocol_or_transport_failure/);
  assert.ok(!f.events.some(e=>e.type==='approval.evidence'||e.type==='tool.finished'||e.type==='execution.ended'));
 }
});
test('Claude pending or denied permission cannot supply successful native execution evidence',async t=>{
 for(const scenario of ['pending','denied','failed-command-without-permission']){
  const f=fixture(t,development);await f.bridge.start('test');announce(f,bash);await f.flush();
  let decision;
  if(scenario!=='failed-command-without-permission')decision=f.bridge.requestPermission(bash);
  if(scenario==='denied'){await f.bridge.respond({...f.response(),decision:'deny'});assert.equal((await decision).behavior,'deny');}
  result(f,bash,scenario==='failed-command-without-permission',{stdout:'',stderr:'failed',interrupted:false});
  await assert.rejects(f.bridge.done);
  if(decision)assert.equal((await decision).behavior,'deny');
  assert.ok(!f.events.some(e=>e.type==='approval.evidence'||e.type==='tool.finished'||e.type==='execution.ended'));
 }
});
test('Claude may report a native denial without a callback but cannot claim it was applied',async t=>{
 const f=fixture(t,development);await f.bridge.start('test');announce(f,bash);await f.flush();result(f,bash,true);
 f.push({type:'result',subtype:'success',is_error:false});f.finish();await f.bridge.done;
 assert.equal(f.events.find(e=>e.type==='tool.finished').status,'failed');
 assert.equal(f.events.find(e=>e.type==='execution.ended').status,'failed');
 assert.ok(!f.events.some(e=>e.type==='approval.evidence'));
});
