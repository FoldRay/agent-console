import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {WebSocketServer} from 'ws';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {consoleScope,parseExecutionClientFrame,EXECUTION_PROTOCOL} from '@agent-console/contracts';
import {connectDaemonControl,readDaemonDescriptor,DaemonStore} from '@agent-console/local-runtime';
import {runLocalDaemon} from '../src/local-daemon.ts';
import {DeviceRegistry} from '../../server/src/device-registry.ts';
const exec=promisify(execFile),pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){const end=Date.now()+20000;while(Date.now()<end){const value=await fn();if(value)return value;await pause(50);}throw Error('remote_integration_timeout');}
for(const mode of ['basic','codex','claude','development'])test(`paired daemon ${mode}: fixture execution, reconnect/restart and exact Session recovery`,{skip:mode==='development'&&(process.platform!=='darwin'||process.arch!=='arm64')},async t=>{
 const directory=realpathSync(mkdtempSync(join(tmpdir(),'fleet-remote-chain-'))),repo=join(directory,'repo'),data=join(directory,'node');mkdirSync(repo);
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{stdio:'pipe'});git('init','-q');git('config','user.email','fixture@example.invalid');git('config','user.name','Fixture');writeFileSync(join(repo,'base.txt'),'fixture');if(mode==='development'){mkdirSync(join(repo,'src'));mkdirSync(join(repo,'test'));writeFileSync(join(repo,'src/add.mjs'),'export const add=(a,b)=>a-b;\n');writeFileSync(join(repo,'test/add.test.mjs'),"import test from 'node:test';import assert from 'node:assert/strict';import {add} from '../src/add.mjs';test('add',()=>assert.equal(add(2,3),5));\n");}git('add','.');git('commit','-qm','initial');
 const db=new DatabaseSync(':memory:'),registry=new DeviceRegistry(db,()=>{}),wss=new WebSocketServer({noServer:true});
 let connection=null,latest=null,connections=0;const pending=new Map();
 const server=createServer(async(req,res)=>{try{
   let text='';for await(const chunk of req)text+=chunk;const body=JSON.parse(text),secret=req.headers.authorization?.slice(7);let result;
   if(req.url==='/device-pairing/start')result=registry.start(body);
   else if(req.url.endsWith('/poll'))result=registry.poll(req.url.split('/')[2],secret);
   else if(req.url.endsWith('/activate'))result=registry.activate(req.url.split('/')[2],secret,body);
   else throw Error();res.setHeader('content-type','application/json');res.end(JSON.stringify(result));
 }catch(error){res.writeHead(error.status??500,{'content-type':'application/json'});res.end('{"error":"fixture_rejected"}');}});
 server.on('upgrade',(req,socket,head)=>{
   try{assert.equal(req.url,'/execution-link');assert.equal(req.headers['sec-websocket-protocol'],EXECUTION_PROTOCOL);registry.authenticate(req.headers.authorization?.slice(7));
   wss.handleUpgrade(req,socket,head,ws=>{
     const epoch=randomUUID();connection={ws,epoch};latest=null;connections++;ws.send(JSON.stringify({type:'welcome',epoch}));
     ws.on('message',raw=>{const frame=parseExecutionClientFrame(JSON.parse(raw.toString()));assert.equal(frame.epoch,epoch);if(frame.type==='catalog'){latest=frame;ws.send(JSON.stringify({type:'ack',epoch,seq:frame.seq}));}else {const p=pending.get(frame.id);if(p){clearTimeout(p.timer);pending.delete(frame.id);p.resolve(frame);}}});
     ws.on('close',()=>{if(connection?.ws===ws){connection=null;latest=null;}});
   });}catch{socket.destroy();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 let controller,done,submitted=false,finished=false;
 const startDaemon=async()=>{controller=new AbortController();let ready;const started=new Promise(r=>ready=r);done=runLocalDaemon({dataDirectory:data,hosts:[],pollIntervalMs:100},controller.signal,ready);await started;};await startDaemon();
 t.after(async()=>{
   if(submitted&&!finished){const local=await connectDaemonControl(readDaemonDescriptor(data));try{await local.request({operation:'task.cancel',payload:{taskId:'task',cancellationId:'cleanup'}});await until(async()=>{const r=await local.request({operation:'task.inspect',payload:{taskId:'task'}});return r.host?.status==='exit_recorded';});}finally{local.close();}}
   controller.abort();await done;for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>server.close(r));for(const p of pending.values())clearTimeout(p.timer);db.close();rmSync(directory,{recursive:true,force:true});
 });
 const cli=join(import.meta.dirname,'../../cli/bin/run.mjs'),native=join(import.meta.dirname,mode==='basic'?'fixtures/demo-codex.mjs':mode==='development'?'fixtures/codex-development-acceptance-server.mjs':'fixtures/session-resume-agent.mjs');
 const nativeArgs=mode==='basic'?[native]:mode==='development'?[native,'completed']:[native,mode,join(directory,'native-session.json'),'retry'];
 const local=async(...args)=>JSON.parse((await exec(process.execPath,[cli,...args,'--data-dir',data,'--json'])).stdout).data;
 await local('workspaces','register','work','--path',repo);await local('agents','register',mode==='claude'?'claude-code':'codex','--id','agent','--executable',process.execPath,...nativeArgs.flatMap(arg=>['--arg',arg]),'--workspace','work');
 let agentRevision=1;
 if(mode==='development'){
   const dependency=join(directory,'runtime.conf');writeFileSync(dependency,'PRIVATE_RUNTIME_CONTENT');
   await local('agents','runtime','configure','agent','--revision','1','--read',dependency);agentRevision=2;
   // Test-only synthetic proof, never installed on a user registration or used as native evidence.
   const store=new DaemonStore(join(data,'daemon.sqlite'));try{const agent=store.agents.get('agent');store.agents.recordSandboxCheck('agent',2,{scope:'codex_command_sandbox_v3',status:'passed',diagnostic:null,registrationRevision:2,nativeVersion:agent.probe.version,adapterVersion:agent.probe.adapterVersion,platform:process.platform,arch:process.arch,nodeVersion:process.version,checkedAt:new Date().toISOString()});}finally{store.close();}
 }
 const start=await local('platform','pair','--url',`http://127.0.0.1:${server.address().port}`,'--name','Fixture','--allow-loopback');
 registry.approve(start.pairing.id,start.pairing.code,{teamId:consoleScope.teamId,subject:consoleScope.ownerSubject,displayName:'Fixture'});
 await until(async()=>(await local('platform','status')).state==='paired');
 await local('execution','authorize','agent','--agent-revision',String(agentRevision),'--workspace','work',...(['basic','development'].includes(mode)?['--tool-profile',mode==='basic'?'fixed_files_v1':'workspace_development_v1']:[]));await until(()=>latest?.lifecycle.phase==='running');
 if(mode==='basic'){assert.equal(latest.capabilities.toolProfiles,1);assert.equal(latest.agents[0].toolProfile,'fixed_files_v1');}
 const selection={...(['basic','development'].includes(mode)?{toolProfile:mode==='basic'?'fixed_files_v1':'workspace_development_v1'}:{}),taskId:'task',registrationId:'agent',workspaceId:'work',grantRevision:1};
 async function remote(operation,payload,expectedError=null){const id=randomUUID(),current=connection;assert.ok(current);const response=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(Error('rpc_timeout:'+operation+':connections='+connections+':socket='+current.ws.readyState));},10000);pending.set(id,{resolve,timer});current.ws.send(JSON.stringify({type:'call',epoch:current.epoch,id,request:{selection,call:{operation,payload}}}));});if(expectedError){assert.equal(response.ok,false);assert.equal(response.error,expectedError);return;}assert.equal(response.ok,true,JSON.stringify(response));return response.data;}
 const workspace=await remote('workspace.prepare',{workspaceId:'work',taskId:'task',sourceRef:'HEAD'});assert.equal(workspace.phase,'ready');
 if(mode!=='basic'&&mode!=='development'){
   await remote('skills.stage',{taskId:'task',skillId:'test',revision:1,files:[{path:'SKILL.md',content:Buffer.from('remaining work from bound skill').toString('base64')}]});
   const command=id=>({protocolVersion:1,commandId:id,scope:{hostInstanceId:id+'-host',attemptId:id+'-attempt',sessionBindingId:id+'-binding'},issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()});
   const first={taskId:'task',registrationId:'agent',expectedRevision:1,command:command('first'),execution:{prompt:'Complete first portion',allowedFiles:['first.txt','result.md','second.txt'],outputs:[{path:'first.txt',required:false},{path:'second.txt',required:true}],skills:[{id:'test',revision:1}],executionTimeoutMs:60000,approvalWaitMs:8000}};
   const settle=async input=>{const answered=new Set();return until(async()=>{
     const page=await remote('task.events',{taskId:'task',attemptId:input.command.scope.attemptId,afterSeq:0,limit:64});
     for(const e of page.events)if(e.type==='approval.requested'&&!answered.has(e.request.scope.interactionId)){
       await remote('respond',{response:{protocolVersion:1,scope:e.request.scope,responseId:input.command.commandId+'-response',expectedRevision:e.request.revision,decision:'allow'}});answered.add(e.request.scope.interactionId);
     }
     const status=await remote('status',{commandId:input.command.commandId});assert.notEqual(status.status,'rejected',JSON.stringify(status));
     return status.status==='exit_recorded'?(await remote('task.events',{taskId:'task',attemptId:input.command.scope.attemptId,afterSeq:0,limit:64})).events:null;
   });};
   assert.equal((await remote('submit-agent',first)).status,'accepted');submitted=true;const prior=await settle(first);finished=true;
   assert.equal(prior.find(e=>e.type==='execution.ended').status,'failed');const nativeSessionId=prior.find(e=>e.type==='session.bound').nativeSessionId;
   const before=connections;controller.abort();await done;await startDaemon();await until(()=>connections>before&&latest?.lifecycle.phase==='running');
   const next={...first,command:command('second'),recovery:{priorCommandId:'first',priorAttemptId:'first-attempt',nativeSessionId},execution:{...first.execution,prompt:'Continue remaining work'}};
   assert.equal(await remote('status',{commandId:'second'}),null);assert.equal((await remote('submit-agent',next)).status,'accepted');finished=false;
   assert.ok(['accepted','launching','running'].includes((await remote('submit-agent',next)).status));
   const current=await settle(next);finished=true;assert.equal(current.find(e=>e.type==='session.bound').nativeSessionId,nativeSessionId);assert.equal(current.find(e=>e.type==='execution.ended').status,'completed');assert.equal(current.filter(e=>e.type==='host.started').length,1);
   assert.equal(readFileSync(join(workspace.directory,'first.txt'),'utf8'),'preserve first');assert.equal(readFileSync(join(workspace.directory,'second.txt'),'utf8'),'remaining work from bound skill');
   await remote('respond',{response:{protocolVersion:1,scope:prior.find(e=>e.type==='approval.requested').request.scope,responseId:'late',expectedRevision:1,decision:'allow'}},'execution_scope_mismatch');
   const history=await remote('task.attempts',{taskId:'task',afterAttemptId:null,limit:64});assert.equal(history.items.length,2);assert.equal(history.items[1].priorCommandId,'first');
   const old=await remote('artifacts.collect',{taskId:'task',attemptId:'first-attempt'});assert.equal(old.attemptId,'first-attempt');assert.equal(old.files.find(file=>file.path==='first.txt').bytes,14);
   await local('execution','revoke','agent','--revision','1');await until(()=>latest?.agents.length===0);
   assert.equal((await remote('task.events',{taskId:'task',attemptId:'first-attempt',afterSeq:0,limit:64})).events.find(e=>e.type==='session.bound').nativeSessionId,nativeSessionId);
   await remote('submit-agent',next,'execution_authorization_changed');assert.deepEqual(await local('observe','list'),[]);return;
 }
 if(mode==='development'){
   assert.equal(latest.agents[0].toolProfile,'workspace_development_v1');assert.equal(latest.agents[0].agentRevision,2);
   assert.doesNotMatch(JSON.stringify(latest),/runtime.conf|runtimeReadRoots|nativeCommand|PRIVATE_RUNTIME_CONTENT/);
   const scope={hostInstanceId:'dev-host',attemptId:'dev-attempt',sessionBindingId:'dev-binding'};
   const input={taskId:'task',registrationId:'agent',expectedRevision:2,command:{protocolVersion:1,commandId:'dev-command',scope,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()},execution:{toolProfile:'workspace_development_v1',prompt:'Fix add and write result.md',allowedFiles:['result.md'],executionTimeoutMs:60000,approvalWaitMs:40000}};
   assert.equal((await remote('submit-agent',input)).status,'accepted');submitted=true;
   const events=()=>remote('task.events',{taskId:'task',attemptId:scope.attemptId,afterSeq:0,limit:64});
   await until(async()=>{const page=await events();return page.events.find(e=>e.type==='approval.requested');});
   const before=connections;connection.ws.terminate();await until(()=>connections>before&&latest?.lifecycle.phase==='running');
   const beforeRestart=connections;controller.abort();await done;await startDaemon();await until(()=>connections>beforeRestart&&latest?.lifecycle.phase==='running');
   assert.ok(['accepted','launching','running'].includes((await remote('submit-agent',input)).status));
   const answered=new Set();await until(async()=>{
     for(const e of (await events()).events)if(e.type==='approval.requested'&&!answered.has(e.request.scope.interactionId)){
       await remote('respond',{response:{protocolVersion:1,scope:e.request.scope,responseId:e.request.scope.interactionId,expectedRevision:e.request.revision,decision:'allow'}});answered.add(e.request.scope.interactionId);
     }
     return (await remote('task.inspect',{taskId:'task'})).host?.status==='exit_recorded';
   });finished=true;
   const page=await events();assert.equal(page.events.filter(e=>e.type==='host.started').length,1);assert.equal(page.events.find(e=>e.type==='execution.ended').status,'completed');assert.equal(answered.size,2);
   assert.ok(page.events.some(e=>e.type==='tool.finished'&&e.exitCode===0));
   assert.match(readFileSync(join(workspace.directory,'src/add.mjs'),'utf8'),/a \+ b/);assert.match(readFileSync(join(repo,'src/add.mjs'),'utf8'),/a-b/);
   const manifest=await remote('artifacts.collect',{taskId:'task',attemptId:scope.attemptId});assert.ok(manifest.files.some(f=>f.path==='result.md'));
   assert.match((await remote('artifact',{taskId:'task'})).text,/Fixed add/);
   writeFileSync(join(directory,'runtime.conf'),'updated dependency');
   await assert.rejects(local('execution','authorize','agent','--agent-revision','2','--revision','1','--workspace','work','--tool-profile','workspace_development_v1'),error=>{
     const {error:failure}=JSON.parse(error.stdout);
     assert.equal(failure.code,'runtime_read_roots_changed');
     assert.equal(failure.retryable,false);
     assert.match(failure.message,/pnpm fleet agents runtime configure/);
     return true;
   });
   await local('agents','runtime','configure','agent','--revision','2','--clear');await until(()=>latest?.agents.length===0);
   await remote('submit-agent',input,'execution_authorization_changed');assert.equal((await remote('status',{commandId:'dev-command'})).status,'exit_recorded');
   assert.match((await remote('artifact',{taskId:'task'})).text,/Fixed add/);return;
 }
 const scope={hostInstanceId:'remote-host',attemptId:'remote-attempt',sessionBindingId:'remote-session'},input={taskId:'task',registrationId:'agent',expectedRevision:1,command:{protocolVersion:1,commandId:'remote-command',scope,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()},execution:{toolProfile:'fixed_files_v1',prompt:'Write result.md.',allowedFiles:['result.md'],executionTimeoutMs:60000,approvalWaitMs:40000}};
 assert.equal((await remote('submit-agent',input)).status,'accepted');submitted=true;
 const events=()=>remote('task.events',{taskId:'task',attemptId:scope.attemptId,afterSeq:0,limit:64});
 const approval=await until(async()=>{const page=await events();return page.events.find(e=>e.type==='approval.requested')?.request;});
 const before=connections;connection.ws.terminate();await until(()=>connections>before&&latest?.lifecycle.phase==='running');
 assert.equal((await remote('status',{commandId:'remote-command'})).scope.attemptId,scope.attemptId);
 const beforeRestart=connections;controller.abort();await done;await startDaemon();await until(()=>connections>beforeRestart&&latest?.lifecycle.phase==='running');
 assert.equal((await remote('task.inspect',{taskId:'task'})).start.commandId,'remote-command');
 await remote('approval',{scope:{...scope,attemptId:'other'},interactionId:approval.scope.interactionId},'execution_scope_mismatch');
 await remote('respond',{response:{protocolVersion:1,scope:approval.scope,responseId:'allow',expectedRevision:approval.revision,decision:'allow'}});
 await until(async()=>{const value=await remote('task.inspect',{taskId:'task'});return value.host?.status==='exit_recorded';});finished=true;
 // Advance only the fixture's persisted copy schedule; production backoff remains unchanged.
 const evidenceSchedule=new DatabaseSync(join(data,'daemon.sqlite'));evidenceSchedule.exec("UPDATE host_evidence_copy SET record=json_set(record,'$.nextPollAt',0)");evidenceSchedule.close();
 await until(async()=>{const value=await remote('task.inspect',{taskId:'task'});return value.host?.executionEvidence?.state==='complete';});
 const independent=await remote('task.evidence',{taskId:'task',attemptId:scope.attemptId,kind:'control',afterSeq:0,limit:64});assert.ok(independent.snapshot.manifest);assert.ok(independent.page.records.some(r=>r.eventType==='native.exited'));
 const approvalEvidence=await remote('task.evidence',{taskId:'task',attemptId:scope.attemptId,kind:'approval',afterSeq:0,limit:64});assert.equal(approvalEvidence.page.records.at(-1).state.status,'applied');
 await remote('task.evidence.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{protocolVersion:1,scope,evidenceId:independent.snapshot.manifest.evidenceId,controlThroughSeq:independent.page.nextSeq,approvalThroughSeq:approvalEvidence.page.nextSeq}});

 const page=await events();assert.equal(page.events.filter(e=>e.type==='host.started').length,1);assert.equal(page.events.find(e=>e.type==='execution.ended').status,'completed');
 const artifact=await remote('artifact',{taskId:'task'});assert.match(artifact.text,/Demo result/);
 // Damage only the isolated fixture's copies while the daemon is stopped; preserve original source identity.
 const recheckConnection=connections;controller.abort();await done;
 const damaged=new DatabaseSync(join(data,'daemon.sqlite')),hostDirectory=damaged.prepare('SELECT directory FROM hosts WHERE host_id=?').get(scope.hostInstanceId).directory;
 const source=new DatabaseSync(join(hostDirectory,'events.sqlite')),original=source.prepare('SELECT * FROM events WHERE seq=2').get();source.exec('DELETE FROM events WHERE seq=2');source.close();
 damaged.prepare('DELETE FROM received_events WHERE host_id=? AND host_seq=2').run(scope.hostInstanceId);damaged.prepare('DELETE FROM host_platform_receipts WHERE host_id=? AND seq=2').run(scope.hostInstanceId);
 damaged.prepare("UPDATE hosts SET cursor=1,status='needs_attention',diagnostic='observation_gap' WHERE host_id=?").run(scope.hostInstanceId);
 const state=JSON.parse(damaged.prepare('SELECT record FROM host_source_collection WHERE host_id=?').get(scope.hostInstanceId).record),startedAt=Date.now()-600001;
 state.repair={policyVersion:1,phase:'exhausted',startedAt,deadline:startedAt+600000,attempts:6,nextRetryAt:Date.now(),afterSeq:state.scannedThroughSeq,targetSeq:state.scannedThroughSeq,lastError:null};
 damaged.prepare('UPDATE host_source_collection SET record=? WHERE host_id=?').run(JSON.stringify(state),scope.hostInstanceId);damaged.close();
 await startDaemon();await until(()=>connections>recheckConnection&&latest?.lifecycle.phase==='running');assert.equal((await remote('task.inspect',{taskId:'task'})).host.cursor,1);assert.deepEqual((await remote('task.evidence',{taskId:'task',attemptId:scope.attemptId,kind:'control',afterSeq:0,limit:64})).page,independent.page);
 const gapInput={taskId:'task',attemptId:scope.attemptId,afterSeq:0,limit:4};
 await until(async()=>{const inspected=await remote('task.inspect',{taskId:'task'});return inspected.host.observationGapProtocol===1&&inspected.host.observationGapLastSeq>0;});
 const firstGaps=await remote('task.observation.gaps',gapInput);assert.ok(firstGaps.reports.some(r=>r.ranges?.some(([a,b])=>a<=2&&b>=2)));
 await remote('task.observation.gaps.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{protocolVersion:1,scope,receivedThroughSeq:firstGaps.nextSeq}});assert.equal((await remote('task.inspect',{taskId:'task'})).host.cursor,1);
 const restored=new DatabaseSync(join(hostDirectory,'events.sqlite'));restored.prepare('INSERT INTO events VALUES(?,?,?)').run(original.seq,original.type,original.payload);restored.close();
 const recheck={taskId:'task',attemptId:scope.attemptId,requestId:'manual-source-scan'};
 const queued=await remote('task.observation.recheck',recheck);assert.ok(['queued','reading','completed'].includes(queued.state));
 const scanned=await until(async()=>{const result=await remote('task.observation.recheck',recheck);return result.state==='completed'?result:null;});assert.equal(scanned.diagnostic,null);
 let gapAfter=firstGaps.nextSeq;const gapUpdates=[];for(let n=0;n<10;n++){const p=await remote('task.observation.gaps',{...gapInput,afterSeq:gapAfter});gapUpdates.push(...p.reports);gapAfter=p.nextSeq;if(p.nextSeq===p.lastSeq)break;}
 assert.ok(gapUpdates.some(r=>r.kind==='sequence'&&r.state==='resolved'));await remote('task.observation.gaps.ack',{taskId:'task',attemptId:scope.attemptId,receipt:{protocolVersion:1,scope,receivedThroughSeq:gapAfter}});
 const repaired=await events();assert.deepEqual(repaired.events,page.events);assert.equal((await remote('artifact',{taskId:'task'})).text,artifact.text);

 await local('execution','revoke','agent','--revision','1');await until(()=>latest?.agents.length===0);
 assert.equal((await remote('artifact',{taskId:'task'})).text,artifact.text);await remote('submit-agent',input,'execution_authorization_changed');
 assert.deepEqual(await local('observe','list'),[]);
});
