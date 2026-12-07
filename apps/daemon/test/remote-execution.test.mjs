import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,renameSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {DaemonStore,GitWorkspaceManager,LocalAgentManager,LocalSkillSources,ArtifactStaging} from '@agent-console/local-runtime';
import {describeAgentProbe} from '@agent-console/adapters';
import {ExecutionPublication} from '../src/execution-publication.ts';
import {RemoteExecution} from '../src/remote-execution.ts';
import {acceptRegisteredStart,dispatchLocalStart} from '../src/local-start.ts';
import {parseHostLaunch,runExecutionHost} from '../src/execution-host.ts';
async function fixture(t,kind='codex'){
 const directory=realpathSync(mkdtempSync(join(tmpdir(),'fleet-remote-execution-'))),repo=join(directory,'repo'),data=join(directory,'node');mkdirSync(repo);mkdirSync(data);
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{stdio:'pipe'});git('init','-q');git('config','user.email','fixture@example.invalid');git('config','user.name','Fixture');writeFileSync(join(repo,'base.txt'),'base');git('add','base.txt');git('commit','-qm','initial');
 const daemon=new DaemonStore(join(data,'daemon.sqlite')),workspaces=new GitWorkspaceManager(data,daemon.workspaces),agents=new LocalAgentManager(daemon.agents,daemon.workspaces,data,describeAgentProbe);
 await workspaces.register('work',repo);await agents.register({registrationId:'agent',agentKind:kind,nativeCommand:{file:process.execPath,args:[join(import.meta.dirname,'fixtures/registered-agent.mjs'),kind]},workspaceIds:['work']});
 let credential={origin:'https://fleet.example.com',secret:'fixture-secret',device:{id:'device',teamId:'team',ownerSubject:'owner',generation:1,expiresAt:new Date(Date.now()+60000).toISOString()}};
 let releaseNow=()=>Date.now();
 let publication=new ExecutionPublication(data,daemon,{credential:()=>credential}),afterAwait=null;const calls=[];
 const target=publication.authorize({registrationId:'agent',agentRevision:1,expectedRevision:0,workspaceIds:['work']}).target;
 const control=async(call,guard)=>{
   calls.push(call);guard();let result;
   if(call.operation==='workspace.prepare'){result=await workspaces.prepare(call.payload.workspaceId,call.payload.taskId,call.payload.sourceRef);await afterAwait?.(call);}
   else if(call.operation==='workspace.task')result=daemon.workspaces.task(call.payload.taskId);
   else if(call.operation==='submit-agent'){result=await acceptRegisteredStart(daemon,workspaces,call.payload,guard,new ArtifactStaging(join(data,'artifact-staging')));await afterAwait?.(call);}
   else if(call.operation==='status')result=daemon.startReceipt(call.payload.commandId);
   else if(call.operation==='task.inspect'){result=daemon.inspectTask(call.payload.taskId);await afterAwait?.(call);}
   else if(call.operation==='task.evidence')result=daemon.taskEvidence(call.payload.taskId,call.payload.attemptId,call.payload.kind,call.payload.afterSeq,call.payload.limit);
   else if(call.operation==='task.evidence.ack')result=daemon.acknowledgeTaskEvidence(call.payload.taskId,call.payload.attemptId,call.payload.receipt);
   else if(call.operation==='task.observation.gaps')result=daemon.taskGapReports(call.payload.taskId,call.payload.attemptId,call.payload.afterSeq,call.payload.limit);
   else if(call.operation==='task.observation.gaps.ack')result=daemon.acknowledgeTaskGaps(call.payload.taskId,call.payload.attemptId,call.payload.receipt);
   else if(call.operation==='task.observation.recheck')result=daemon.requestSourceRecheck(call.payload.taskId,call.payload.attemptId,call.payload.requestId);
   else if(call.operation==='task.events.window')result=daemon.taskWindow(call.payload.taskId,call.payload.attemptId,call.payload.limit);
   else if(call.operation==='task.events.ack')result=daemon.acknowledgeTaskWindow(call.payload.taskId,call.payload.attemptId,call.payload.receipt);
   else if(call.operation==='task.events')result=daemon.taskEvents(call.payload.taskId,call.payload.attemptId,call.payload.afterSeq,call.payload.limit);
   else if(call.operation==='artifacts.release'){const authorize=()=>{guard();daemon.assertArtifactRelease(call.payload.taskId,call.payload.attemptId,releaseNow());};result=new ArtifactStaging(join(data,'artifact-staging')).release(call.payload.manifest,authorize);}
   else if(call.operation==='artifacts.collect')result=new ArtifactStaging(join(data,'artifact-staging')).get(call.payload.taskId,call.payload.attemptId);
   else if(call.operation==='skills.list'||call.operation==='skills.read'){const sources=new LocalSkillSources(data);result=call.operation==='skills.list'?sources.list(call.payload.workspaceId):sources.read(call.payload.workspaceId,call.payload.sourceId);await afterAwait?.(call);}
   else if(call.operation==='task.cancel')result={accepted:daemon.cancelPending(call.payload.taskId)};
   else if(call.operation==='respond'||call.operation==='approval'){await afterAwait?.(call);guard();result={accepted:true};}
   else throw Error('unexpected fixture operation');
   return result;
 };
 let remote=new RemoteExecution(publication,daemon,control);
 t.after(()=>{publication.close();daemon.close();rmSync(directory,{recursive:true,force:true});});
 const select=(id='task')=>({taskId:id,registrationId:'agent',workspaceId:'work',grantRevision:1});
 const call=(operation,payload,id='task',as=target)=>remote.call(as,{selection:select(id),call:{operation,payload}});
 const prepare=(id='task')=>call('workspace.prepare',{workspaceId:'work',taskId:id,sourceRef:'HEAD'},id);
 const start=(id='task')=>({taskId:id,registrationId:'agent',expectedRevision:1,command:{protocolVersion:1,commandId:'command-'+id,scope:{hostInstanceId:'host-'+id,attemptId:'attempt-'+id,sessionBindingId:'session-'+id},issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()},execution:{prompt:'fixture',allowedFiles:['result.md'],executionTimeoutMs:10000,approvalWaitMs:5000}});
 return {set releaseTime(now){releaseNow=()=>now;},directory,data,daemon,workspaces,agents,target,calls,call,prepare,start,select,raw:(value,as=target)=>remote.call(as,value),get publication(){return publication;},set afterAwait(fn){afterAwait=fn;},forget(){credential=null;publication.reconcile();},restart(){publication.close();publication=new ExecutionPublication(data,daemon,{credential:()=>credential});remote=new RemoteExecution(publication,daemon,control);}};
}
test('paired skills expose only explicit registrations and recheck authorization without creating a Task',async t=>{
 const f=await fixture(t),folder=join(f.directory,'guide');mkdirSync(folder);writeFileSync(join(folder,'SKILL.md'),'---\nname: guide\ndescription: Fixture\n---\nPrivate registered text');const sources=new LocalSkillSources(f.data);sources.register('guide','work',folder);
 const request=(operation,sourceId)=>({kind:'skills',selection:{registrationId:'agent',workspaceId:'work',grantRevision:1},call:{operation,payload:{workspaceId:'work',...(sourceId?{sourceId}:{})}}});
 assert.equal((await f.raw(request('skills.list'))).length,1);assert.match(Buffer.from((await f.raw(request('skills.read','guide'))).files[0].content,'base64').toString(),/Private registered text/);
 await assert.rejects(f.raw(request('skills.read','unregistered')),/skill_source_not_found/);
 await assert.rejects(f.raw(request('skills.list'),{...f.target,ownerSubject:'other'}),/execution_authorization_changed/);
 f.afterAwait=()=>f.publication.revoke('agent',1);await assert.rejects(f.raw(request('skills.read','guide')),/execution_authorization_changed/);await assert.rejects(f.raw(request('skills.list')),/execution_authorization_changed/);
 assert.deepEqual(f.daemon.startReceipts(),[]);assert.equal(f.publication.store.task('guide'),null);
});
test('explicit fixed profile survives paired preparation, admission and restart while altered selections fail',async t=>{
 const f=await fixture(t),grant=f.publication.authorize({registrationId:'agent',agentRevision:1,expectedRevision:1,workspaceIds:['work'],toolProfile:'fixed_files_v1'});
 assert.equal(grant.revision,2);assert.equal(f.publication.catalog(f.target)[0].toolProfile,'fixed_files_v1');
 const selection={...f.select(),grantRevision:2,toolProfile:'fixed_files_v1'};
 const call=(operation,payload,select=selection)=>f.raw({selection:select,call:{operation,payload}});
 await call('workspace.prepare',{workspaceId:'work',taskId:'task',sourceRef:'HEAD'});
 const start=f.start();start.execution.toolProfile='fixed_files_v1';
 assert.equal((await call('submit-agent',start)).status,'accepted');f.restart();
 assert.equal(f.publication.store.task('task').start.execution.toolProfile,'fixed_files_v1');
 assert.equal((await call('submit-agent',start)).status,'accepted');
 await assert.rejects(call('workspace.task',{taskId:'task'},{...selection,toolProfile:'workspace_development_v1'}),/execution_task_not_bound/);
 await assert.rejects(call('workspace.prepare',{workspaceId:'work',taskId:'task',sourceRef:'HEAD'},{...selection,toolProfile:'workspace_development_v1'}),/execution_tool_profile_mismatch/);
 f.publication.revoke('agent',2);
 assert.equal((await call('status',{commandId:start.command.commandId})).status,'accepted');
 await assert.rejects(call('submit-agent',start),/execution_authorization_changed/);
 let launched=0;await dispatchLocalStart(f.daemon,async()=>{launched++;},Date.now,async id=>f.publication.verifyStart(id));
 assert.equal(launched,0);assert.equal(f.daemon.startReceipt(start.command.commandId).status,'rejected');
});
test('unverified development profile cannot bypass publication or local admission and private host requires explicit read snapshot',async t=>{
 const f=await fixture(t),original=f.publication.store.get('agent');
 assert.throws(()=>f.publication.authorize({registrationId:'agent',agentRevision:1,expectedRevision:1,workspaceIds:['work'],toolProfile:'workspace_development_v1'}),(process.platform==='darwin'&&process.arch==='arm64'?/development_sandbox_verification_required/:/execution_tool_profile_unsupported/));
 assert.deepEqual(f.publication.store.get('agent'),original);
 const start=f.start();start.execution.toolProfile='workspace_development_v1';
 await assert.rejects(acceptRegisteredStart(f.daemon,f.workspaces,start),(process.platform==='darwin'&&process.arch==='arm64'?/development_sandbox_verification_required/:/execution_tool_profile_unsupported/));
 assert.equal(f.daemon.startReceipt(start.command.commandId),null);
 const launch={...start.execution,scope:start.command.scope,cwd:f.directory,stateDirectory:join(f.directory,'unsupported-host'),allowedFiles:[join(f.directory,'result.md')],nativeCommand:{file:process.execPath,args:[]}};
 assert.throws(()=>parseHostLaunch(launch),/invalid_runtime_read_snapshot/);
 await assert.rejects(runExecutionHost(launch),/invalid_runtime_read_snapshot/);
 assert.deepEqual(f.daemon.hosts(),[]);
});
async function failedTask(f){
 const workspace=await f.prepare(),first=f.start();first.execution.outputs=[];first.execution.executionTimeoutMs=60000;
 await f.call('submit-agent',first);f.daemon.claimStart(Date.now());
 const events=[{seq:1,type:'host.started',...first.command.scope},{seq:2,type:'session.bound',nativeSessionId:'original-session'},{seq:3,type:'execution.ended',status:'failed'},{seq:4,type:'native.exited',code:0,turnEndObserved:true}];
 f.daemon.ingest(first.command.scope.hostInstanceId,{events,nextSeq:4,lastSeq:4});f.daemon.setStatus(first.command.scope.hostInstanceId,'exit_recorded');f.daemon.reconcileStarts(Date.now());writeFileSync(join(workspace.directory,'result.md'),'first partial output');
 const next=(id='next')=>({...first,command:{...first.command,commandId:id,scope:{hostInstanceId:id+'-host',attemptId:id+'-attempt',sessionBindingId:id+'-binding'}},recovery:{priorCommandId:first.command.commandId,priorAttemptId:first.command.scope.attemptId,nativeSessionId:'original-session'},execution:{...first.execution,prompt:'Continue the remaining work'}});
 return {first,workspace,next};
}
test('paired recovery binds fresh Attempt while historical status, events and sealed artifacts remain scoped',async t=>{
 const f=await fixture(t),{first,workspace,next}=await failedTask(f),input=next();
 assert.equal(await f.call('status',{commandId:input.command.commandId}),null);
 assert.equal((await f.call('submit-agent',input)).status,'accepted');f.restart();assert.equal((await f.call('submit-agent',input)).status,'accepted');
 assert.equal((await f.call('status',{commandId:first.command.commandId})).status,'exit_recorded');
 assert.equal((await f.call('task.events',{taskId:'task',attemptId:first.command.scope.attemptId,afterSeq:0,limit:64})).events.length,4);
 const history=await f.call('task.attempts',{taskId:'task',afterAttemptId:null,limit:1});assert.equal(history.nextAfterAttemptId,first.command.scope.attemptId);
 assert.equal((await f.call('task.attempts',{taskId:'task',afterAttemptId:history.nextAfterAttemptId,limit:1})).items[0].priorCommandId,first.command.commandId);
 writeFileSync(join(workspace.directory,'result.md'),'changed after recovery');const manifest=await f.call('artifacts.collect',{taskId:'task',attemptId:first.command.scope.attemptId});assert.equal(new ArtifactStaging(join(f.data,'artifact-staging')).read(manifest,manifest.files[0].candidateId).toString(),'first partial output');
 await assert.rejects(f.call('respond',{response:{protocolVersion:1,scope:{...first.command.scope,interactionId:'old'},responseId:'old-response',expectedRevision:1,decision:'allow'}}),/execution_scope_mismatch/);
 assert.equal((await f.call('approval',{scope:first.command.scope,interactionId:'old'})).accepted,true);
 await f.prepare('other');assert.equal(await f.call('status',{commandId:first.command.commandId},'other'),null);await assert.rejects(f.call('task.events',{taskId:'other',attemptId:first.command.scope.attemptId,afterSeq:0,limit:64},'other'),/execution_scope_mismatch/);
});
test('different paired recovery commands compete for one predecessor without losing either original binding',async t=>{
 const f=await fixture(t),{first,next}=await failedTask(f);
 const results=await Promise.allSettled([f.call('submit-agent',next('one')),f.call('submit-agent',next('two'))]);
 assert.equal(results.filter(r=>r.status==='fulfilled'&&r.value.status==='accepted').length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);
 assert.equal(f.publication.store.attempts('task',null,64).items.length,2);assert.equal(f.daemon.taskAttempts('task').items.length,2);assert.equal(f.publication.store.taskForCommand(first.command.commandId).start.command.commandId,first.command.commandId);
});
test('reservation survives restart before admission, and a lost admission reply replays without another host',async t=>{
 const f=await fixture(t),{next}=await failedTask(f),input=next();
 f.daemon.verifyRecovery(input);f.publication.store.bindStart('task',input);f.restart();
 f.afterAwait=call=>{if(call.operation==='submit-agent')throw Error('reply_lost');};
 await assert.rejects(f.call('submit-agent',input),/reply_lost/);assert.equal(f.daemon.startReceipt(input.command.commandId).status,'accepted');f.afterAwait=null;f.restart();
 assert.equal((await f.call('submit-agent',input)).status,'accepted');assert.equal(f.daemon.hosts().length,2);assert.equal(f.publication.store.attempts('task',null,64).items.length,2);
});
test('revocation during recovery restores unaccepted predecessor and retains history without launching',async t=>{
 const f=await fixture(t),{first,next}=await failedTask(f),verify=f.workspaces.verify.bind(f.workspaces);
 f.workspaces.verify=async id=>{const result=await verify(id);f.publication.revoke('agent',1);return result;};
 const input=next();await assert.rejects(f.call('submit-agent',input),/execution_authorization_changed/);
 assert.equal(f.daemon.startReceipt(input.command.commandId),null);assert.equal(f.publication.store.task('task').start.command.commandId,first.command.commandId);
 const history=await f.call('task.attempts',{taskId:'task',afterAttemptId:null,limit:64});assert.equal(history.items.length,2);assert.equal(history.items[1].receipt,null);assert.equal(f.daemon.hosts().length,1);
});
test('preflight rejection reconciles paired pointer to predecessor and allows a new recovery command',async t=>{
 const f=await fixture(t),{first,next}=await failedTask(f);await f.call('submit-agent',next('rejected'));
 let launched=0;await dispatchLocalStart(f.daemon,async()=>launched++,Date.now,async()=>{throw Error('fixture_preflight');});assert.equal(launched,0);
 assert.equal((await f.call('status',{commandId:'rejected'})).status,'rejected');assert.equal(f.publication.store.task('task').start.command.commandId,first.command.commandId);
 f.restart();assert.equal((await f.call('submit-agent',next('retry'))).status,'accepted');assert.equal(f.publication.store.attempts('task',null,64).items.length,3);
});
for(const reason of ['session','unknown','cancelled'])test(`paired recovery rejects ${reason} before reserving a command`,async t=>{
 const f=await fixture(t),{first,next}=await failedTask(f),input=next();
 if(reason==='session')input.recovery.nativeSessionId='foreign-session';
 if(reason==='unknown')f.daemon.setStatus(first.command.scope.hostInstanceId,'execution_unknown');
 if(reason==='cancelled')f.daemon.requestTaskCancellation('task','cancel');
 await assert.rejects(f.call('submit-agent',input),new RegExp(reason==='session'?'recovery_session_mismatch':reason==='unknown'?'recovery_execution_not_stopped':'recovery_cancelled'));
 assert.equal(f.publication.store.attempts('task',null,64).items.length,1);assert.equal(f.publication.store.task('task').start.command.commandId,first.command.commandId);assert.equal(f.daemon.startReceipt(input.command.commandId),null);
});
test('prepared Task binding survives restart/reply loss and cannot adopt a local Task or change target',async t=>{
 const f=await fixture(t);await f.workspaces.prepare('work','local','HEAD');await assert.rejects(f.prepare('local'),/execution_task_conflict/);
 const task=await f.prepare();f.restart();assert.deepEqual(await f.prepare(),task);
 assert.equal(await f.call('status',{commandId:'unbound-command'}),null);assert.equal(f.calls.filter(c=>c.operation==='status').length,0);
 await assert.rejects(f.call('workspace.prepare',{workspaceId:'work',taskId:'task',sourceRef:'main'}),/execution_task_conflict/);
 for(const change of [{ownerSubject:'other'},{teamId:'other'},{deviceId:'other'},{origin:'https://other.example.com'}])await assert.rejects(f.call('task.inspect',{taskId:'task'},'task',{...f.target,...change}),/execution_scope_mismatch/);
 assert.equal(f.publication.store.task('task').preparedRoot.directory,task.directory);assert.equal(f.daemon.startReceipts().length,0);
});
test('frozen starts and command/Attempt scopes cannot be replayed across Tasks',async t=>{
 const f=await fixture(t);await f.prepare();await f.prepare('other');const input=f.start();
 assert.equal((await f.call('submit-agent',input)).status,'accepted');f.restart();assert.equal((await f.call('submit-agent',input)).status,'accepted');assert.equal(f.daemon.hosts().length,1);
 await assert.rejects(f.call('submit-agent',{...input,execution:{...input.execution,prompt:'changed'}}),/execution_start_conflict/);
 for(const change of [{commandId:input.command.commandId},{scope:{...f.start('other').command.scope,hostInstanceId:input.command.scope.hostInstanceId}},{scope:{...f.start('other').command.scope,attemptId:input.command.scope.attemptId}},{scope:{...f.start('other').command.scope,sessionBindingId:input.command.scope.sessionBindingId}}]){
   const other=f.start('other');await assert.rejects(f.call('submit-agent',{...other,command:{...other.command,...change}},'other'),/execution_start_conflict/);
 }
 const count=f.calls.filter(c=>c.operation==='status').length;assert.equal(await f.call('status',{commandId:'other'}),null);assert.equal(f.calls.filter(c=>c.operation==='status').length,count);
 for(const attemptId of [null,'other'])await assert.rejects(f.call('task.events',{taskId:'task',attemptId,afterSeq:0,limit:64}),/execution_scope_mismatch/);
 await assert.rejects(f.call('approval',{scope:{...input.command.scope,attemptId:'other'},interactionId:'request'}),/execution_scope_mismatch/);
 assert.equal((await f.call('status',{commandId:input.command.commandId})).status,'accepted');
});
test('revocation blocks new work and allow decisions while same-target queries, deny and cancellation can drain',async t=>{
 const f=await fixture(t);await f.prepare();const input=f.start();await f.call('submit-agent',input);f.publication.revoke('agent',1);
 assert.equal((await f.call('task.inspect',{taskId:'task'})).start.status,'accepted');
 await assert.rejects(f.call('submit-agent',input),/execution_authorization_changed/);await assert.rejects(f.prepare('other'),/execution_authorization_changed/);
 const response={protocolVersion:1,scope:{...input.command.scope,interactionId:'request'},responseId:'response',expectedRevision:1,decision:'allow'};
 await assert.rejects(f.call('respond',{response}),/execution_authorization_changed/);
 assert.equal((await f.call('respond',{response:{...response,decision:'deny'}})).accepted,true);
 assert.equal((await f.call('task.cancel',{taskId:'task',cancellationId:'cancel'})).accepted,true);
 assert.equal((await f.call('status',{commandId:input.command.commandId})).reason,'cancelled_before_launch');
 f.forget();await assert.rejects(f.call('task.inspect',{taskId:'task'}),/execution_scope_mismatch/);
});
test('revocation during async preparation and admission cannot be bypassed by an earlier check',async t=>{
 const f=await fixture(t);f.afterAwait=async()=>f.publication.revoke('agent',1);
 await assert.rejects(f.prepare(),/execution_authorization_changed/);assert.equal(f.daemon.startReceipts().length,0);
 assert.ok(f.publication.store.task('task'));assert.equal(f.publication.store.task('task').preparedRoot,null);
 const g=await fixture(t);await g.prepare();const verify=g.workspaces.verify.bind(g.workspaces);
 g.workspaces.verify=async id=>{const value=await verify(id);g.publication.revoke('agent',1);return value;};
 const input=g.start();await assert.rejects(g.call('submit-agent',input),/execution_authorization_changed/);assert.equal(g.daemon.startReceipt(input.command.commandId),null);assert.ok(g.publication.store.task('task').start);
});
test('revoked accepted execution never invokes launch and releases capacity without changing its frozen request',async t=>{
 const f=await fixture(t);await f.prepare();const input=f.start();await f.call('submit-agent',input);f.publication.revoke('agent',1);let launched=0;
 await dispatchLocalStart(f.daemon,async()=>launched++,Date.now,async id=>{await f.agents.verifyStart(id);f.publication.verifyStart(id);});
 assert.equal(launched,0);assert.equal(f.daemon.startReceipt(input.command.commandId).reason,'preflight_rejected');assert.equal(f.daemon.hosts().length,0);assert.deepEqual(f.publication.store.task('task').start,input);
});
test('result retrieval is bound to the prepared directory, fixed filename and size; read replies cannot cross forget',async t=>{
 const f=await fixture(t),task=await f.prepare();writeFileSync(join(task.directory,'result.md'),'result');
 assert.deepEqual(await f.call('artifact',{taskId:'task'}),{name:'result.md',text:'result',bytes:6});f.publication.revoke('agent',1);assert.equal((await f.call('artifact',{taskId:'task'})).text,'result');
 writeFileSync(join(task.directory,'result.md'),'x'.repeat(262145));await assert.rejects(f.call('artifact',{taskId:'task'}),/artifact_limit/);
 renameSync(task.directory,task.directory+'-old');mkdirSync(task.directory);writeFileSync(join(task.directory,'result.md'),'other task');await assert.rejects(f.call('artifact',{taskId:'task'}),/execution_workspace_changed/);
 const g=await fixture(t);await g.prepare();g.afterAwait=async()=>g.forget();await assert.rejects(g.call('task.inspect',{taskId:'task'}),/execution_scope_mismatch/);
});
test('result retrieval rejects a symbolic link to another task', {skip:process.platform==='win32'?'File symlink privileges require Windows native evidence':false},async t=>{
 const f=await fixture(t),task=await f.prepare();const outside=join(f.directory,'private.txt');writeFileSync(outside,'private');symlinkSync(outside,join(task.directory,'result.md'));await assert.rejects(f.call('artifact',{taskId:'task'}),/artifact_path_invalid/);
});
test('recovery launch pins a shorter platform deadline instead of gaining time while queued',async t=>{
 const f=await fixture(t),{next}=await failedTask(f),input=next();input.execution.executionTimeoutMs=8000;input.execution.approvalWaitMs=1000;
 assert.equal((await f.call('submit-agent',input)).status,'accepted');let plan;
 await dispatchLocalStart(f.daemon,async value=>{plan=value;});
 assert.equal(plan.executionDeadline,new Date(Date.parse(input.command.issuedAt)+8000).toISOString());assert.equal(plan.resume.nativeSessionId,'original-session');
});

const developmentPlatform=process.platform==='darwin'&&process.arch==='arm64';
async function developmentFixture(t,kind){
 const f=await fixture(t,kind),dependency=join(f.directory,'runtime.conf');writeFileSync(dependency,'PRIVATE_RUNTIME_BODY');
 const agent=f.daemon.agents.configureRuntimeReads('agent',1,[dependency]);
 // Synthetic registration proof: these tests validate plumbing, never native sandbox behavior.
 f.daemon.agents.recordSandboxCheck('agent',agent.revision,{scope:kind==='claude'?'claude_bash_sandbox_v1':'codex_command_sandbox_v3',status:'passed',diagnostic:null,registrationRevision:agent.revision,nativeVersion:agent.probe.version,adapterVersion:agent.probe.adapterVersion,platform:process.platform,arch:process.arch,nodeVersion:process.version,checkedAt:new Date().toISOString()});
 f.publication.reconcile();
 const grant=f.publication.authorize({registrationId:'agent',agentRevision:agent.revision,expectedRevision:2,workspaceIds:['work'],toolProfile:'workspace_development_v1'});
 const selection={...f.select(),grantRevision:grant.revision,toolProfile:'workspace_development_v1'};
 const call=(operation,payload)=>f.raw({selection,call:{operation,payload}});
 const start=f.start();start.expectedRevision=agent.revision;start.execution.toolProfile='workspace_development_v1';
 return {f,dependency,grant,call,start,prepare:()=>call('workspace.prepare',{workspaceId:'work',taskId:'task',sourceRef:'HEAD'})};
}
for(const kind of ['codex','claude']){
test(kind+' registered development publishes only explicit capability and freezes local runtime paths across replay and restart',{skip:!developmentPlatform},async t=>{
 const {f,dependency,grant,call,start,prepare}=await developmentFixture(t,kind);await prepare();
 assert.equal(f.publication.catalog(f.target)[0].toolProfile,'workspace_development_v1');
 assert.doesNotMatch(JSON.stringify(f.publication.catalog(f.target)),/runtimeReadRoots|runtime.conf|nativeCommand/);
 for(const injection of [{runtimeReadRoots:[]},{nativeCommand:{file:process.execPath,args:[]}}])await assert.rejects(call('submit-agent',{...start,execution:{...start.execution,...injection}}));
 assert.equal(f.daemon.startReceipt(start.command.commandId),null);
 assert.equal((await call('submit-agent',start)).status,'accepted');f.restart();
 assert.equal(f.publication.store.get('agent').toolProfile,'workspace_development_v1');
 assert.equal((await call('submit-agent',start)).status,'accepted');
 const binding=f.daemon.agents.start(start.command.commandId);assert.equal(binding.snapshot.runtimeReadRoots[0].path,dependency);
 await f.agents.verifyStart(start.command.commandId);f.publication.verifyStart(start.command.commandId);
 const claim=f.daemon.claimStart(Date.now());assert.equal(claim.plan.toolProfile,'workspace_development_v1');
 assert.deepEqual(claim.plan.runtimeReadRoots,binding.snapshot.runtimeReadRoots);assert.equal(claim.plan.nativeCommand.file,binding.snapshot.probe.resolvedFile);
 assert.deepEqual(claim.plan.allowedFiles,[join(f.daemon.workspaces.task('task').directory,'result.md')]);
 f.daemon.agents.beginSandboxCheck('agent',2);
 assert.equal((await acceptRegisteredStart(f.daemon,f.workspaces,start)).status,'launching');
 assert.deepEqual(f.daemon.agents.start(start.command.commandId),binding);
 await assert.rejects(f.agents.verifyStart(start.command.commandId),/development_sandbox_verification_required/);
 assert.throws(()=>f.publication.require('agent',grant.revision,f.target,'work','workspace_development_v1'),/execution_authorization_changed/);
 assert.deepEqual(f.publication.catalog(f.target),[]);
});
for(const change of ['sandbox-proof','runtime-file','native-version'])test(`${kind} registered development ${change} invalidation before spawn durably rejects without launching`,{skip:!developmentPlatform},async t=>{
 const {f,dependency,call,start,prepare}=await developmentFixture(t,kind);await prepare();await call('submit-agent',start);
 const original=f.daemon.agents.start(start.command.commandId);
 if(change==='sandbox-proof')f.daemon.agents.beginSandboxCheck('agent',2);
 if(change==='runtime-file')writeFileSync(dependency,'changed dependency identity');
 if(change==='native-version'){
   // Refresh observes a version change, as it does when the local executable is upgraded.
   const protocol={...describeAgentProbe(kind),versionPattern:kind==='codex'?/codex-cli (0\.153)\.4/:/(2\.1)\.258/};
   const manager=new LocalAgentManager(f.daemon.agents,f.daemon.workspaces,f.data,()=>protocol);
   await manager.refresh('agent',2);
 }
 let launches=0;await dispatchLocalStart(f.daemon,async()=>{launches++;},Date.now,async id=>{await f.agents.verifyStart(id);f.publication.verifyStart(id);});
 assert.equal(launches,0);assert.equal(f.daemon.startReceipt(start.command.commandId).status,'rejected');
 assert.deepEqual(f.daemon.agents.start(start.command.commandId),original);
 f.restart();assert.equal(f.daemon.startReceipt(start.command.commandId).status,'rejected');assert.deepEqual(f.publication.catalog(f.target),[]);
});
test(kind+' registered development rechecks same-revision proof after asynchronous workspace verification',{skip:!developmentPlatform},async t=>{
 const {f,call,start,prepare}=await developmentFixture(t,kind);await prepare();
 const verify=f.workspaces.verify.bind(f.workspaces);f.workspaces.verify=async id=>{const result=await verify(id);f.daemon.agents.beginSandboxCheck('agent',2);return result;};
 await assert.rejects(call('submit-agent',start),/execution_authorization_changed/);
 assert.equal(f.daemon.startReceipt(start.command.commandId),null);assert.deepEqual(f.daemon.hosts(),[]);
});
test(kind+' registered development recovery preserves Session, runtime permissions and prior Attempt outputs',{skip:!developmentPlatform},async t=>{
 const {f,call,start,prepare}=await developmentFixture(t,kind);
 const {first,next}=await failedTask({...f,call,prepare,start:()=>structuredClone(start)});
 const input=next();assert.equal((await call('submit-agent',input)).status,'accepted');f.restart();
 assert.equal((await call('submit-agent',input)).status,'accepted');await f.agents.verifyStart(input.command.commandId);
 const claim=f.daemon.claimStart(Date.now());assert.equal(claim.plan.toolProfile,'workspace_development_v1');
 assert.deepEqual(claim.plan.resume,{priorAttemptId:first.command.scope.attemptId,nativeSessionId:'original-session'});
 assert.deepEqual(claim.plan.runtimeReadRoots,f.daemon.agents.start(first.command.commandId).snapshot.runtimeReadRoots);
 const attempts=await call('task.attempts',{taskId:'task',afterAttemptId:null,limit:64});assert.equal(attempts.items.length,2);
 assert.equal((await call('artifacts.collect',{taskId:'task',attemptId:first.command.scope.attemptId})).attemptId,first.command.scope.attemptId);
 await assert.rejects(call('submit-agent',{...input,execution:{...input.execution,toolProfile:'fixed_files_v1'}}),/execution_tool_profile_mismatch/);
});

}

test('relay exposes only its scanned boundary while source tail is still unread, including after ACK filtering',async t=>{
 const f=await fixture(t);await f.prepare();const start=f.start();await f.call('submit-agent',start);const scope=start.command.scope;
 const events=[{seq:1,type:'host.started',...scope},{seq:2,type:'message'}];
 f.daemon.ingestWindow(scope.hostInstanceId,{protocolVersion:1,scope,afterSeq:0,nextSeq:2,lastSeq:900,events});
 const read=()=>f.call('task.events.window',{taskId:'task',attemptId:scope.attemptId,limit:64});
 assert.equal((await read()).window.nextSeq,2);assert.equal((await read()).window.lastSeq,900);
 await f.call('task.events.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{protocolVersion:1,scope,receivedThroughSeq:2,receivedRanges:[[1,2]],sourceThroughSeq:900}});
 const page=(await read()).window;assert.deepEqual(page.events,[]);assert.equal(page.nextSeq,2);assert.equal(page.lastSeq,900);
 const {parseObservationWindow}=await import('@agent-console/contracts');assert.deepEqual(parseObservationWindow(page),page);
 assert.equal(f.daemon.sourceCollection(scope.hostInstanceId).repair,null);
});

test('paired range transfer binds ACKs to the owned Attempt and retransmits only unacknowledged events',async t=>{
 const f=await fixture(t);await f.prepare();const start=f.start();await f.call('submit-agent',start);const scope=start.command.scope;
 const events=[{seq:1,type:'host.started',...scope},{seq:3,type:'native.exited'}];
 f.daemon.ingestWindow(scope.hostInstanceId,{protocolVersion:1,scope,afterSeq:0,nextSeq:3,lastSeq:3,events});
 const read=()=>f.call('task.events.window',{taskId:'task',attemptId:scope.attemptId,limit:64});
 const page=await read();assert.deepEqual(page.window.events,events);assert.deepEqual((await read()).window.events,events);
 const ack={protocolVersion:1,scope,receivedThroughSeq:1,receivedRanges:[[1,1],[3,3]],sourceThroughSeq:3};
 await f.call('task.events.ack',{taskId:'task',attemptId:scope.attemptId,receipt:ack});await f.call('task.events.ack',{taskId:'task',attemptId:scope.attemptId,receipt:ack});assert.deepEqual((await read()).window.events,[]);
 await assert.rejects(f.call('task.events.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{...ack,receivedThroughSeq:3}}),/invalid_observation_receipt/);
 await assert.rejects(f.call('task.events.ack',{taskId:'task',attemptId:'foreign',receipt:{...ack,scope:{...scope,attemptId:'foreign'}}}),/execution_scope_mismatch/);
 f.daemon.ingestWindow(scope.hostInstanceId,{protocolVersion:1,scope,afterSeq:1,nextSeq:2,lastSeq:3,events:[{seq:2,type:'message'}]});assert.deepEqual((await read()).window.events.map(e=>e.seq),[2]);
 f.restart();assert.deepEqual((await read()).window.events.map(e=>e.seq),[2]);
 f.daemon.ingestWindow(scope.hostInstanceId,{protocolVersion:1,scope,afterSeq:3,nextSeq:6,lastSeq:6,events:[{seq:4,type:'message'}]});
 await assert.rejects(f.call('task.events.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{...ack,receivedThroughSeq:0,sourceThroughSeq:6,receivedRanges:[[4,4],[6,6]]}}),/invalid_observation_receipt/);assert.deepEqual((await read()).window.events.map(e=>e.seq),[2,4]);
 const db=new DatabaseSync(join(f.data,'daemon.sqlite'));try{assert.equal(db.prepare('SELECT count(*) n FROM received_events').get().n,4);}finally{db.close();}
});


test('manual source recheck requires the published Attempt and current grant, without another start',async t=>{
 const f=await fixture(t);await f.prepare();const start=f.start();await f.call('submit-agent',start);f.daemon.claimStart(Date.now());
 const input={taskId:'task',attemptId:start.command.scope.attemptId,requestId:'scan'};
 const before=f.daemon.startReceipts().length,first=await f.call('task.observation.recheck',input);assert.equal(first.state,'queued');assert.deepEqual(await f.call('task.observation.recheck',input),first);
 await assert.rejects(f.call('task.observation.recheck',{...input,attemptId:'foreign'}),/execution_scope_mismatch/);
 f.publication.revoke('agent',1);await assert.rejects(f.call('task.observation.recheck',{...input,requestId:'after-revoke'}),/execution_authorization_changed/);assert.equal(f.daemon.startReceipts().length,before);
});


test('independent source gap reads and ACKs bind the original published Attempt',async t=>{
 const f=await fixture(t);await f.prepare();const start=f.start();await f.call('submit-agent',start);f.daemon.claimStart(Date.now());const scope=start.command.scope;
 f.daemon.ingestWindow(scope.hostInstanceId,{protocolVersion:1,scope,afterSeq:0,nextSeq:3,lastSeq:3,events:[{seq:1,type:'host.started',...scope},{seq:3,type:'host.failed'}]});
 const input={taskId:'task',attemptId:scope.attemptId,afterSeq:0,limit:4},page=await f.call('task.observation.gaps',input);assert.equal(page.reports.length,1);assert.deepEqual(page.reports[0].ranges,[[2,2]]);
 const receipt={protocolVersion:1,scope,receivedThroughSeq:page.nextSeq};await f.call('task.observation.gaps.ack',{taskId:'task',attemptId:scope.attemptId,receipt});assert.equal(f.daemon.observationReceipt(scope.hostInstanceId).receivedThroughSeq,1);
 await assert.rejects(f.call('task.observation.gaps',{...input,attemptId:'foreign'}),/execution_scope_mismatch/);
 await assert.rejects(f.call('task.observation.gaps.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{...receipt,scope:{...scope,sessionBindingId:'foreign'}}}),/event_scope_mismatch/);
 f.publication.revoke('agent',1);assert.deepEqual(await f.call('task.observation.gaps',input),page);
});

test('sealed evidence pages and independent receipts remain bound to the original published Attempt',async t=>{
 const f=await fixture(t);await f.prepare();const start=f.start();await f.call('submit-agent',start);f.daemon.claimStart(Date.now());const scope=start.command.scope,at=new Date().toISOString();
 const seal={protocolVersion:1,scope,sealId:'seal',finalSeq:1,exitSeq:1,sealedAt:at,coverage:'mapped_events_only'},approvals={protocolVersion:1,scope,sealId:'approval-seal',finalSeq:0,interactionCount:0,sealedAt:at},manifest={protocolVersion:1,scope,evidenceId:'evidence',sealId:'seal',finalSeq:1,approvals,sealedAt:at};
 f.daemon.executionEvidence.observe(scope.hostInstanceId,manifest,seal);f.daemon.executionEvidence.receive(scope.hostInstanceId,'control',{protocolVersion:1,scope,afterSeq:0,nextSeq:1,lastSeq:1,records:[{seq:1,eventType:'native.exited',kind:'critical',event:{type:'native.exited',code:0}}]});f.daemon.executionEvidence.receive(scope.hostInstanceId,'approval',{protocolVersion:1,scope,afterSeq:0,nextSeq:0,lastSeq:0,records:[]},approvals);
 const input={taskId:'task',attemptId:scope.attemptId,kind:'control',afterSeq:0,limit:64},reply=await f.call('task.evidence',input);assert.equal(reply.snapshot.state,'complete');assert.equal(reply.page.records.length,1);
 const receipt={protocolVersion:1,scope,evidenceId:'evidence',controlThroughSeq:1,approvalThroughSeq:0};assert.deepEqual(await f.call('task.evidence.ack',{taskId:'task',attemptId:scope.attemptId,receipt}),receipt);assert.equal(f.daemon.observationReceipt(scope.hostInstanceId).receivedThroughSeq,0);
 await assert.rejects(f.call('task.evidence',{...input,attemptId:'foreign'}),/execution_scope_mismatch/);await assert.rejects(f.call('task.evidence.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{...receipt,scope:{...scope,sessionBindingId:'foreign'}}}),/scope_mismatch/);
 f.publication.revoke('agent',1);assert.deepEqual(await f.call('task.evidence',input),reply);
});

test('paired artifact release independently checks stop, recovery window, receipt and ownership',async t=>{
 const f=await fixture(t),{first,workspace}=await failedTask(f),stage=new ArtifactStaging(join(f.data,'artifact-staging'));
 const manifest=stage.collect({taskId:'task',attemptId:first.command.scope.attemptId,workspace:workspace.directory,exit:{attemptId:first.command.scope.attemptId,observation:'exit_recorded'}}),payload={taskId:'task',attemptId:manifest.attemptId,manifest};
 await assert.rejects(f.call('artifacts.release',payload),/artifact_recovery_window_open/);f.releaseTime=Date.now()+86400000;
 await assert.rejects(f.call('artifacts.release',payload,'task',{...f.target,teamId:'other'}),/execution_scope_mismatch/);
 await f.prepare('other');await assert.rejects(f.call('artifacts.release',{...payload,taskId:'other',manifest:{...manifest,taskId:'other'}},'other'),/execution_scope_mismatch/);
 await assert.rejects(f.call('artifacts.release',{...payload,attemptId:'foreign',manifest:{...manifest,attemptId:'foreign'}}),/execution_scope_mismatch/);
 const {parseDemoCall}=await import('@agent-console/contracts');assert.throws(()=>parseDemoCall({operation:'artifacts.release',payload}),/forbidden/);
 f.daemon.setStatus(first.command.scope.hostInstanceId,'running');await assert.rejects(f.call('artifacts.release',payload),/artifact_execution_not_stopped/);f.daemon.setStatus(first.command.scope.hostInstanceId,'exit_recorded');
 assert.deepEqual(await f.call('artifacts.release',payload),{collectionId:manifest.collectionId,state:'released'});f.restart();assert.deepEqual(await f.call('artifacts.release',payload),{collectionId:manifest.collectionId,state:'released'});
 assert.throws(()=>stage.read(manifest,'file-00'),/staging_expired/);
 f.publication.revoke('agent',1);await assert.rejects(f.call('artifacts.release',payload),/execution_authorization_changed/);
});

test('node history retirement is paired-only and rejects foreign task, Attempt and revoked grants',async t=>{
 const f=await fixture(t);await f.prepare();const start=f.start();await f.call('submit-agent',start);
 const receipt={protocolVersion:1,scope:start.command.scope,sealId:'seal',evidenceId:'proof',finalSeq:1,approvalThroughSeq:0,gapThroughSeq:0},payload={taskId:'task',attemptId:start.command.scope.attemptId,receipt};
 const {parseDemoCall}=await import('@agent-console/contracts');assert.throws(()=>parseDemoCall({operation:'task.history.release',payload}),/forbidden/);
 await assert.rejects(f.call('task.history.release',payload,'task',{...f.target,teamId:'foreign'}),/execution_scope_mismatch/);
 await assert.rejects(f.call('task.history.release',{...payload,attemptId:'foreign',receipt:{...receipt,scope:{...receipt.scope,attemptId:'foreign'}}}),/execution_scope_mismatch/);
 await f.prepare('other');await assert.rejects(f.call('task.history.release',{...payload,taskId:'other'},'other'),/execution_scope_mismatch/);
 f.publication.revoke('agent',1);await assert.rejects(f.call('task.history.release',payload),/execution_authorization_changed/);
});
