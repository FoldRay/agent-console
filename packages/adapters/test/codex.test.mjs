// Protocol fixture shape captured from native config/read; not an isolation proof.
const networkConfig=(profile)=>({default_permissions:profile,permissions:{[profile]:{extends:null,network:{"enabled":true,"proxy_url":"http://127.0.0.1:0","enable_socks5":false,"socks_url":"socks5://127.0.0.1:0","enable_socks5_udp":false,"allow_upstream_proxy":false,"dangerously_allow_non_loopback_proxy":false,"dangerously_allow_all_unix_sockets":false,"mode":"limited","domains":{},"unix_sockets":{},"allow_local_binding":false,"mitm":null}}},features:{network_proxy:{"enabled":true,"domains":{},"unix_sockets":{},"allow_local_binding":false,"allow_upstream_proxy":false}}});
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CodexBridge} from '../src/index.ts';
function fixture(options={}, resumeError=false, proofPatch={},rpcErrors={},configPatch={}){
 let wake;const queue=[];let closed=false;const sent=[];const events=[];let counter=0;
 const push=m=>{queue.push(m);wake?.();};
 const scope={hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'};
 const proof=p=>({cwd:p.cwd,runtimeWorkspaceRoots:p.runtimeWorkspaceRoots,approvalPolicy:p.approvalPolicy,approvalsReviewer:p.approvalsReviewer,activePermissionProfile:{id:p.permissions,extends:null},...proofPatch});
 const transport={send(m){sent.push(m);if(rpcErrors[m.method]){push({id:m.id,error:{code:-32603,message:rpcErrors[m.method]}});return;}if(m.method==='turn/interrupt')push({id:m.id,result:{}});if(m.method==='config/read')push({id:m.id,result:{config:{...networkConfig('fleet_test'),...configPatch,mcp_servers:{'private.tool':{url:'PRIVATE',tool_timeout_sec:null}}}}});if(m.method==='initialize')push({id:m.id,result:{}});if(m.method==='thread/resume')push(resumeError?{id:m.id,error:{code:-32000,message:'missing'}}:{id:m.id,result:{thread:{id:'thread'},...proof(m.params)}});if(m.method==='thread/start')push({id:m.id,result:{thread:{id:'thread'},...proof(m.params)}});if(m.method==='turn/start')push({id:m.id,result:{turn:{id:'turn'}}});},messages:(async function*(){while(!closed){if(!queue.length)await new Promise(r=>wake=r);while(queue.length)yield queue.shift();}})()};
 const bridge=new CodexBridge(transport,{scope,cwd:'/fixture',approvalWaitMs:1000,now:()=>0,newId:()=>`request-${++counter}`,allowPath:p=>p==='/fixture/file',emit:e=>events.push(e),...options},'fleet_test');
 const flush=()=>new Promise(r=>setImmediate(r));
 const approval=async()=>{push({method:'item/started',params:{threadId:'thread',turnId:'turn',item:{type:'fileChange',id:'item',changes:[{path:'/fixture/file',kind:{type:'add'}}]}}});push({id:0,method:'item/fileChange/requestApproval',params:{threadId:'thread',turnId:'turn',itemId:'item'}});await flush();return events.find(e=>e.type==='approval.requested').request;};
 const response=r=>({protocolVersion:1,scope:r.scope,responseId:'answer',expectedRevision:1,decision:'allow'});
 const end=()=>{closed=true;wake?.();};return {bridge,push,sent,events,approval,response,flush,end};
}
test('resolved alone never marks approval accepted; matching completed tool does',async()=>{
 const f=fixture();await f.bridge.start('test');const request=await f.approval();await f.bridge.respond(f.response(request));
 f.push({method:'serverRequest/resolved',params:{threadId:'thread',requestId:0}});await f.flush();assert.ok(!f.events.some(e=>e.type==='approval.evidence'));
 f.push({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{type:'fileChange',id:'item',status:'completed'}}});await f.flush();assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,1);f.end();
});
test('duplicate decision and mismatched host never write native response twice',async()=>{
 const f=fixture();await f.bridge.start('test');const request=await f.approval();const response=f.response(request);
 await assert.rejects(f.bridge.respond({...response,scope:{...response.scope,hostInstanceId:'old-host'}}));
 await f.bridge.respond(response);await assert.rejects(f.bridge.respond(response));assert.equal(f.sent.filter(m=>m.id===0).length,1);f.end();
});
test('wrong turn native approval fails and never reaches common approval UI',async()=>{
 const f=fixture();await f.bridge.start('test');f.push({id:0,method:'item/fileChange/requestApproval',params:{threadId:'thread',turnId:'other',itemId:'item'}});
 await assert.rejects(f.bridge.done);assert.ok(!f.events.some(e=>e.type==='approval.requested'));f.end();
});
test('native cleanup before response prevents late authorization',async()=>{
 const f=fixture();await f.bridge.start('test');const request=await f.approval();f.push({method:'serverRequest/resolved',params:{threadId:'thread',requestId:0}});await f.flush();
 await assert.rejects(f.bridge.respond(f.response(request)));assert.ok(f.events.some(e=>e.type==='approval.closed'));f.end();
});

test('Codex exposes a bounded dynamic reader and returns tool results without file approval',async()=>{
 const reads=[];const f=fixture({readSkill:args=>{reads.push(args);if(args.path==='bad')throw new Error('private');return 'attachment';}});
 await f.bridge.start('read');
 assert.equal(f.sent.find(m=>m.method==='initialize').params.capabilities.experimentalApi,true);
 assert.equal(f.sent.find(m=>m.method==='thread/start').params.dynamicTools[0].name,'fleet_read_skill');
 const params={threadId:'thread',turnId:'turn',callId:'read1',tool:'fleet_read_skill',namespace:null,arguments:{path:'file'}};
 f.push({method:'item/started',params:{threadId:'thread',turnId:'turn',item:{id:'read1',type:'dynamicToolCall',tool:'fleet_read_skill',namespace:null}}});
 f.push({id:100,method:'item/tool/call',params});await f.flush();
 assert.deepEqual(f.sent.find(m=>m.id===100).result,{success:true,contentItems:[{type:'inputText',text:'attachment'}]});
 f.push({id:101,method:'item/tool/call',params:{...params,callId:'read2',arguments:{path:'bad'}}});await f.flush();
 assert.equal(f.sent.find(m=>m.id===101).result.success,false);assert.equal(reads.length,2);
 assert.ok(!f.events.some(e=>e.type==='approval.requested'));f.end();
});
for(const changed of [{turnId:'other'},{threadId:'other'},{tool:'shell'},{namespace:'other'}])test('Codex rejects mismatched skill calls '+JSON.stringify(changed),async()=>{
 let calls=0;const f=fixture({readSkill:()=>{calls++;return 'secret';}});await f.bridge.start('read');
 f.push({id:100,method:'item/tool/call',params:{threadId:'thread',turnId:'turn',callId:'read1',tool:'fleet_read_skill',namespace:null,arguments:{path:'file'},...changed}});
 await assert.rejects(f.bridge.done);assert.equal(calls,0);f.end();
});

test('interrupted turns refuse new skill reads even before turn completion arrives',async()=>{
 let calls=0;const f=fixture({readSkill:()=>{calls++;return 'private';}});await f.bridge.start('read');await f.bridge.interrupt();
 f.push({id:100,method:'item/tool/call',params:{threadId:'thread',turnId:'turn',callId:'read1',tool:'fleet_read_skill',arguments:{path:'file'}}});
 await assert.rejects(f.bridge.done);assert.equal(calls,0);f.end();
});

test('explicit Session resume preserves the native thread and starts exactly one new turn under original restrictions',async()=>{
 const f=fixture({resume:{priorAttemptId:'prior',nativeSessionId:'thread'},readSkill:()=> 'skill'});
 await f.bridge.start('Continue remaining work');
 assert.deepEqual(f.sent.filter(m=>m.method).map(m=>m.method),['initialize','initialized','config/read','thread/resume','turn/start']);
 const p=f.sent.find(m=>m.method==='thread/resume').params;assert.equal(p.threadId,'thread');assert.equal(p.cwd,'/fixture');assert.equal(p.sandbox,'read-only');assert.equal(p.approvalPolicy,'on-request');assert.equal(p.config['features.shell_tool'],false);assert.equal(p.dynamicTools,undefined);
 assert.equal(f.events.find(e=>e.type==='session.bound').nativeSessionId,'thread');
 const request=await f.approval();assert.equal(request.scope.attemptId,'attempt-1');await assert.rejects(f.bridge.respond({...f.response(request),scope:{...request.scope,attemptId:'prior'}}));f.end();
});
test('wrong resumed thread never becomes a binding or starts a turn and cannot fall back to a new Session',async()=>{
 const f=fixture({resume:{priorAttemptId:'prior',nativeSessionId:'wanted'}});
 await assert.rejects(f.bridge.start('continue'),/native_session_mismatch/);await assert.rejects(f.bridge.done,/native_session_mismatch/);
 assert.ok(!f.sent.some(m=>['thread/start','thread/fork','turn/start'].includes(m.method)));assert.ok(!f.events.some(e=>e.type==='session.bound'));f.end();
});

test('missing or incompatible Codex Session fails without creating a replacement conversation',async()=>{
 const f=fixture({resume:{priorAttemptId:'prior',nativeSessionId:'thread'}},true);
 await assert.rejects(f.bridge.start('continue'),/native_rpc_error/);await assert.rejects(f.bridge.done,/native_rpc_error/);
 assert.equal(f.sent.filter(m=>m.method==='thread/resume').length,1);assert.ok(!f.sent.some(m=>['thread/start','thread/fork','turn/start'].includes(m.method)));f.end();
});
for(const [info,eligible] of [['internalServerError',true],['serverOverloaded',true],[{httpConnectionFailed:{httpStatusCode:503}},true],[{responseStreamDisconnected:{httpStatusCode:null}},false],[{httpConnectionFailed:{httpStatusCode:401}},false],['usageLimitExceeded',false],['rateLimitExceeded',false],['other',false],[undefined,false]])test(`Codex classifies only structured provider failures: ${JSON.stringify(info)}`,async()=>{
 const f=fixture();await f.bridge.start('test');
 f.push({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'failed',error:{codexErrorInfo:info,message:'Server unavailable retry now'}}}});
 await f.bridge.done;assert.equal(f.events.find(e=>e.type==='execution.ended').failure,eligible?'provider_unavailable':undefined);f.end();
});

function commandFixture(options={}){
 const f=fixture({toolProfile:'workspace_development_v1',allowCommand:(_command,cwd)=>cwd==='/fixture',...options});
 const material={command:'pnpm test',cwd:'/fixture'};
 const item=(method,patch={})=>f.push({method,params:{threadId:'thread',turnId:'turn',item:{type:'commandExecution',id:'command-item',...material,status:method==='item/started'?'inProgress':'completed',exitCode:method==='item/started'?null:0,aggregatedOutput:null,...patch}}});
 const ask=(patch={},id=50)=>f.push({id,method:'item/commandExecution/requestApproval',params:{threadId:'thread',turnId:'turn',itemId:'command-item',kind:'command',...patch}});
 return {...f,item,ask};
}
test('development Codex binds restricted permissions explicitly and ordinary commands expose bounded results',async()=>{
 const f=commandFixture();try{
 await f.bridge.start('test');const thread=f.sent.find(m=>m.method==='thread/start').params,turn=f.sent.find(m=>m.method==='turn/start').params;
 assert.equal(thread.permissions,'fleet_test');assert.equal(thread.sandbox,undefined);assert.deepEqual(thread.runtimeWorkspaceRoots,['/fixture']);assert.equal(thread.approvalsReviewer,'user');assert.equal(thread.config['features.shell_tool'],true);assert.equal(thread.approvalPolicy,'on-request');
 assert.equal(turn.permissions,'fleet_test');assert.equal(turn.sandboxPolicy,undefined);assert.equal(turn.approvalsReviewer,'user');
 f.item('item/started');f.item('item/completed',{aggregatedOutput:'x'.repeat(20000),exitCode:0});await f.flush();
 assert.deepEqual(f.events.find(e=>e.type==='tool.started'),{type:'tool.started',toolId:'command-item',tool:'command',command:'pnpm test',cwd:'/fixture'});
 const finished=f.events.find(e=>e.type==='tool.finished');assert.equal(finished.output.length,16384);assert.equal(finished.outputTruncated,true);assert.equal(finished.exitCode,0);
 assert.equal(f.events.filter(e=>e.type==='approval.requested').length,0);
 }finally{f.end();}
});
test('command approval freezes item materials, ignores proposed permanent rules, and requires actual completion evidence',async()=>{
 const f=commandFixture();try{
 await f.bridge.start('test');f.item('item/started');
 const params={reason:'Need permission',availableDecisions:['accept','decline','acceptForSession'],proposedExecpolicyAmendment:['pnpm','test']};f.ask(params);await f.flush();
 const request=f.events.find(e=>e.type==='approval.requested').request;
 assert.equal(request.interactionKind,'command_execution');assert.equal(request.command,'pnpm test');assert.equal(request.cwd,'/fixture');assert.equal(request.reason,'Need permission');
 assert.ok(Object.isFrozen(request)&&Object.isFrozen(request.scope));assert.equal('proposedExecpolicyAmendment' in request,false);
 await f.bridge.respond(f.response(request));await assert.rejects(f.bridge.respond(f.response(request)),/approval_binding_invalid/);
 assert.deepEqual(f.sent.find(m=>m.id===50),{id:50,result:{decision:'accept'}});
 f.push({method:'serverRequest/resolved',params:{threadId:'thread',requestId:50}});await f.flush();assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,0);
 f.item('item/completed',{status:'failed',exitCode:1,aggregatedOutput:'1 test failed'});await f.flush();
 assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,1);assert.equal(f.events.find(e=>e.type==='tool.finished').status,'failed');
 }finally{f.end();}
});
test('command denial is one-time decline; native rejection and missing exit code do not prove execution',async()=>{
 for(const scenario of ['deny','missing-exit','declined']){
  const f=commandFixture();try{
  await f.bridge.start('test');f.item('item/started');f.ask();await f.flush();const request=f.events.find(e=>e.type==='approval.requested').request;
  await f.bridge.respond({...f.response(request),decision:scenario==='deny'?'deny':'allow'});
  assert.equal(f.sent.find(m=>m.id===50).result.decision,scenario==='deny'?'decline':'accept');
  f.item('item/completed',{status:scenario==='missing-exit'?'failed':'declined',exitCode:null});await f.flush();
  assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,0);assert.equal(f.events.filter(e=>e.type==='approval.closed').length,1);
  }finally{f.end();}
 }
});
test('native command request variants and mismatched scopes cannot become ordinary command approval',async()=>{
 for(const patch of [{threadId:'other'},{turnId:'other'},{itemId:'other'},{command:'different'},{cwd:'/outside'},{kind:'writeStdin'},{kind:null},
  {approvalId:'subcommand'},{environmentId:'remote'},{networkApprovalContext:{host:'example.com',protocol:'https'}},
  {additionalPermissions:{network:{enabled:true},fileSystem:null}},{availableDecisions:['acceptForSession','cancel']},{env:{PRIVATE:'not-for-projection'}}]){
  const f=commandFixture();try{await f.bridge.start('test');f.item('item/started');f.ask(patch);await assert.rejects(f.bridge.done);
   assert.equal(f.events.filter(e=>e.type==='approval.requested').length,0);assert.ok(f.sent.find(m=>m.id===50).error);
   assert.doesNotMatch(JSON.stringify(f.events),/not-for-projection/);
  }finally{f.end();}
 }
});
test('command materials, item identity and lifecycle cannot change between start and completion',async()=>{
 for(const scenario of ['duplicate-start','changed-command','changed-cwd','unknown-item','double-completion','after-completion','duplicate-approval','changed-turn']){
  const f=commandFixture();try{
   await f.bridge.start('test');f.item('item/started');
   if(scenario==='duplicate-start')f.item('item/started');
   if(scenario==='changed-command')f.item('item/completed',{command:'other'});
   if(scenario==='changed-cwd')f.item('item/completed',{cwd:'/outside'});
   if(scenario==='unknown-item')f.item('item/completed',{id:'different'});
   if(scenario==='double-completion'){f.item('item/completed');f.item('item/completed');}
   if(scenario==='after-completion'){f.item('item/completed');f.ask();}
   if(scenario==='duplicate-approval'){f.ask();f.ask({},51);}
   if(scenario==='changed-turn')f.push({method:'turn/started',params:{threadId:'thread',turn:{id:'other'}}});
   await assert.rejects(f.bridge.done);assert.equal(f.events.filter(e=>e.type==='approval.evidence').length,0);
   const pending=f.events.find(e=>e.type==='approval.requested');if(pending)await assert.rejects(f.bridge.respond(f.response(pending.request)),/approval_binding_invalid/);
  }finally{f.end();}
 }
});
test('command response rechecks local policy, deadline, old scope, cleanup and interruption',async()=>{
 for(const scenario of ['policy','deadline','scope','cleanup','interrupt']){
  let allowed=true,now=0;const f=commandFixture({allowCommand:()=>allowed,now:()=>now});try{
   await f.bridge.start('test');f.item('item/started');f.ask();await f.flush();const request=f.events.find(e=>e.type==='approval.requested').request,response=f.response(request);
   if(scenario==='policy')allowed=false;if(scenario==='deadline')now=1000;if(scenario==='scope')response.scope={...response.scope,attemptId:'old'};
   if(scenario==='cleanup'){f.push({method:'serverRequest/resolved',params:{threadId:'thread',requestId:50}});await f.flush();}
   if(scenario==='interrupt')await f.bridge.interrupt();
   await assert.rejects(f.bridge.respond(response),/approval_binding_invalid/);assert.equal(f.sent.filter(m=>m.id===50).length,0);
  }finally{f.end();}
 }
});
test('unfinished command prevents successful completion and automatic provider recovery classification',async()=>{
 for(const status of ['completed','failed']){
  const f=commandFixture();try{await f.bridge.start('test');f.item('item/started');f.push({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status,error:{codexErrorInfo:'serverOverloaded'}}}});await f.bridge.done;
   const end=f.events.find(e=>e.type==='execution.ended');assert.equal(end.status,'failed');assert.equal(end.failure,undefined);
  }finally{f.end();}
 }
});
test('legacy file mode rejects commands and development requires an explicit local command policy',async()=>{
 assert.throws(()=>fixture({toolProfile:'workspace_development_v1'}),/command_policy_required/);
 const f=commandFixture({toolProfile:'fixed_files_v1'});try{await f.bridge.start('test');f.item('item/started');await assert.rejects(f.bridge.done);assert.equal(f.events.filter(e=>e.type==='tool.started').length,0);}finally{f.end();}
});

for (const resume of [false,true]) for (const patch of [
 {activePermissionProfile:null}, {activePermissionProfile:{id:'fleet_other',extends:null}},
 {activePermissionProfile:{id:'fleet_test',extends:':workspace'}}, {cwd:'/other'},
 {runtimeWorkspaceRoots:['/fixture','/other']}, {approvalPolicy:'never'}, {approvalsReviewer:'auto_review'},
]) test(`development ${resume?'resume':'start'} refuses unproven permissions ${JSON.stringify(patch)}`, async()=>{
 const f=fixture({toolProfile:'workspace_development_v1',allowCommand:()=>true,...(resume?{resume:{priorAttemptId:'prior',nativeSessionId:'thread'}}:{})},false,patch);
 try{await assert.rejects(f.bridge.start('test'),/native_permission_profile_mismatch/);await assert.rejects(f.bridge.done);
 assert.equal(f.sent.some(m=>m.method==='turn/start'),false);assert.equal(f.events.some(e=>e.type==='session.bound'),false);
 assert.equal(f.sent.filter(m=>m.method==='thread/start').length,resume?0:1);
 }finally{f.end();}
});
test('development resume selects the new process profile for the original thread and next turn',async()=>{
 const f=fixture({toolProfile:'workspace_development_v1',allowCommand:()=>true,resume:{priorAttemptId:'prior',nativeSessionId:'thread'}});
 try{await f.bridge.start('continue');
 const request=f.sent.find(m=>m.method==='thread/resume').params;assert.equal(request.threadId,'thread');assert.equal(request.permissions,'fleet_test');assert.equal('sandbox' in request,false);
 assert.equal(f.sent.find(m=>m.method==='turn/start').params.permissions,'fleet_test');assert.equal(f.sent.some(m=>m.method==='thread/start'),false);
 }finally{f.end();}
});
test('development bridge cannot start without a local named permission definition',()=>{
 assert.throws(()=>new CodexBridge({send(){throw Error('must not send');},messages:[]},{toolProfile:'workspace_development_v1',allowCommand:()=>true}),/native_permission_profile_required/);
});

for(const [method,message,expected] of [
 ['thread/start','Failed to initialize session: sandbox-exec PRIVATE_ERROR_PATH Operation not permitted','native_sandbox_startup_denied'],
 ['thread/resume','Failed to initialize session: sandbox PRIVATE_ERROR_PATH Permission denied','native_sandbox_startup_denied'],
 ['turn/start','Failed to initialize session: sandbox Operation not permitted PRIVATE_ERROR_PATH','native_rpc_error'],
 ['thread/start','Unknown model PRIVATE_ERROR_PATH','native_rpc_error'],
])test(`RPC diagnostics are bounded and scoped to native startup: ${method} / ${expected}`,async()=>{
 const f=fixture(method==='thread/resume'?{resume:{priorAttemptId:'prior',nativeSessionId:'thread'}}:{},false,{}, {[method]:message});
 try{
  await assert.rejects(f.bridge.start('fixture'),e=>e.message===expected);
  await assert.rejects(f.bridge.done,e=>e.message===expected);
  if(method!=='turn/start')assert.equal(f.sent.some(m=>m.method==='turn/start'),false);
  assert.doesNotMatch(JSON.stringify(f.events),/PRIVATE_ERROR_PATH/);
 }finally{f.end();}
});

for(const options of [{},{resume:{priorAttemptId:'prior',nativeSessionId:'thread'}},{toolProfile:'workspace_development_v1',allowCommand:()=>true}])test('Fleet excludes host tool injection on new and resumed native threads '+JSON.stringify(options),async()=>{
 const f=fixture(options);try{await f.bridge.start('test');const p=f.sent.find(m=>['thread/start','thread/resume'].includes(m.method)).params;
 for(const feature of ['apps','plugins','remote_plugin']){assert.equal(p.config['features.'+feature],false);assert.ok(CodexBridge.stdioArgs.some((arg,index,args)=>arg==='--disable'&&args[index+1]===feature));}
 assert.equal(Object.hasOwn(p.config.mcp_servers['private.tool'],'tool_timeout_sec'),false);assert.equal(p.config.mcp_servers['private.tool'].enabled,false);assert.equal(p.config.mcp_servers['private.tool'].required,false);assert.ok(!JSON.stringify(f.events).includes('PRIVATE'));
 assert.equal(p.config['features.shell_tool'],options.toolProfile==='workspace_development_v1');
 }finally{f.end();}
});

test('native file edits expose actual start paths for task monitoring',async()=>{const f=fixture();try{await f.bridge.start('write');await f.approval();assert.deepEqual(f.events.find(e=>e.type==='tool.started'),{type:'tool.started',toolId:'item',tool:'edit',path:'/fixture/file'});}finally{f.end();}});
test('failed effective config read never starts a native thread or model turn',async()=>{const f=fixture({},false,{}, {'config/read':'PRIVATE_CONFIG_ERROR'});try{await assert.rejects(f.bridge.start('test'),/native_rpc_error/);assert.ok(!f.sent.some(m=>['thread/start','thread/resume','turn/start'].includes(m.method)));assert.ok(!JSON.stringify(f.events).includes('PRIVATE'));}finally{f.end();}});

test('Linux development rejects an ineffective proxy before creating a thread',{skip:process.platform!=='linux'},async()=>{
 const f=fixture({toolProfile:'workspace_development_v1',allowCommand:()=>true},false,{}, {},{features:{network_proxy:false}});
 try{await assert.rejects(f.bridge.start('test'),/native_network_policy_mismatch/);assert.ok(!f.sent.some(m=>['thread/start','thread/resume','turn/start'].includes(m.method)));}finally{f.end();}
});

test('turn completion does not resolve drain before EOF',async()=>{
 const f=fixture();try{
  await f.bridge.start('test');f.push({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});await f.bridge.done;
  let drained=false;void f.bridge.drained.then(()=>{drained=true;});await f.flush();assert.equal(drained,false);
  f.push({method:'fixture/tail',params:{private:'PRIVATE_TAIL_DATA'}});await f.flush();f.end();await f.bridge.drained;
  assert.equal(drained,true);assert.ok(f.events.some(e=>e.type==='observation.notice'&&e.method==='fixture/tail'));assert.doesNotMatch(JSON.stringify(f.events),/PRIVATE_TAIL_DATA/);
 }finally{f.end();}
});
test('a protocol failure after completed turn still rejects drain',async()=>{
 const f=fixture();try{
  await f.bridge.start('test');f.push({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});await f.bridge.done;
  f.push({id:999,result:{private:'PRIVATE_TAIL_DATA'}});await assert.rejects(f.bridge.drained,/native_protocol_or_transport_failure/);
  assert.doesNotMatch(JSON.stringify(f.events),/PRIVATE_TAIL_DATA/);
 }finally{f.end();}
});
