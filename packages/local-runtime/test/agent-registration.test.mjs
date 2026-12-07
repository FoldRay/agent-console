import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DaemonStore,LocalAgentManager,probeAgent } from '../src/index.ts';
const fixtureProgram=fileURLToPath(new URL('./fixtures/agent-probe.mjs',import.meta.url));

for(const profile of ['fixed_files_v1','workspace_development_v1'])test(`registered ${profile} preflight uses the persisted runtime snapshot and refuses a newer registration`,{skip:profile==='workspace_development_v1'&&(process.platform!=='darwin'||process.arch!=='arm64')},async t=>{
 const f=fixture(t,kind=>({...protocol(kind),adapterVersion:'codex-file-write-v1'})),file=join(f.dir,'runtime.conf'),version=join(f.dir,'version');writeFileSync(file,'runtime v1');writeFileSync(version,'0.153.4');await f.manager.register(f.config('codex','normal',version));
 f.store.agents.configureRuntimeReads('agent',1,[file]);
 // Synthetic receipt exercises registration binding; it is not native sandbox evidence.
 const agent=await f.manager.verifySandbox('agent',2,async()=>({status:'passed',diagnostic:null}));
 f.store.workspaces.plan({taskId:'task',workspaceId:'workspace',sourceRef:'HEAD',baseCommit:'a'.repeat(40),directory:join(f.dir,'task'),phase:'planned',diagnostic:null,gitDirectory:null});
 f.store.workspaces.transition('task','creating');f.store.workspaces.transition('task','ready',null,join(f.dir,'git'));
 const now=Date.now(),scope={hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'};
 const command={protocolVersion:1,commandId:'start',scope,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString()};
 const request={command,taskId:'task',registrationId:'agent',expectedRevision:2,execution:{toolProfile:profile,prompt:'fixture',allowedFiles:['result.md'],executionTimeoutMs:60000,approvalWaitMs:1000}};
 // Internal store fixture verifies the frozen binding independently of daemon admission.
 f.store.acceptStart(command,{scope,stateDirectory:join(f.dir,'state')},now,'task',{registrationId:'agent',revision:2,snapshot:agent,request});
 await f.manager.verifyStart('start');f.reopen();writeFileSync(file,'runtime v2');
 if(profile==='workspace_development_v1')await assert.rejects(f.manager.verifyStart('start'),/runtime_read_roots_changed/);
 else await f.manager.verifyStart('start');
 assert.equal(f.store.agents.start('start').snapshot.runtimeReadRoots[0].identity,agent.runtimeReadRoots[0].identity);
 f.store.agents.configureRuntimeReads('agent',2,[file]);
 await assert.rejects(f.manager.verifyStart('start'),/registration_changed/);
});

test('runtime read configuration uses CAS, survives restart and registration replay, and clears old receipts',async t=>{
 const f=fixture(t),file=join(f.dir,'runtime.conf');writeFileSync(file,'PRIVATE_RUNTIME_BODY');
 const config=f.config();await f.manager.register(config);
 await f.manager.verifySandbox('agent',1,async()=>({status:'passed',diagnostic:null}));
 const updated=f.store.agents.configureRuntimeReads('agent',1,[file]);assert.equal(updated.revision,2);assert.equal(updated.sandboxCheck,undefined);
 assert.equal(f.store.agents.configureRuntimeReads('agent',2,[file]).revision,2);
 assert.throws(()=>f.store.agents.configureRuntimeReads('agent',1,[]),/registration_changed/);
 f.reopen();assert.equal((await f.manager.register(config)).runtimeReadRoots.length,1);
 assert.equal(f.store.agents.runtimeReads('agent').status,'current');
 assert.equal(f.store.agents.list(null,1).items[0].runtimeRead.count,1);
 assert.doesNotMatch(JSON.stringify(f.store.agents.list(null,1)),/runtime.conf|PRIVATE_RUNTIME_BODY/);
 writeFileSync(file,'changed');assert.equal(f.store.agents.runtimeReads('agent').status,'changed');
 assert.equal(f.store.agents.configureRuntimeReads('agent',2,[file]).revision,3);
 assert.equal(f.store.agents.configureRuntimeReads('agent',3,[]).revision,4);
 assert.equal(f.store.agents.configureRuntimeReads('agent',4,[]).revision,4);
 f.reopen();assert.equal(f.store.agents.runtimeReads('agent').count,0);
 f.store.agents.disable('agent');assert.throws(()=>f.store.agents.configureRuntimeReads('agent',5,[file]),/agent_disabled/);
 const db=new DatabaseSync(f.database,{readOnly:true});try{assert.doesNotMatch(JSON.stringify(db.prepare('SELECT record FROM agent_audit').all()),/runtime.conf|PRIVATE_RUNTIME_BODY/);}finally{db.close();}
});
const protocol=kind=>({adapterVersion:kind+'-fixture-v1',versionPattern:kind==='codex'?/^codex-cli (\d+\.\d+\.\d+)$/m:/^(\d+\.\d+\.\d+) \(Claude Code\)$/m,helpArgs:kind==='codex'?['app-server','--help']:['--help'],requiredHelp:['--listen','stream-json']});
function fixture(t,describe=protocol){
 const dir=mkdtempSync(join(tmpdir(),'fleet-registry-'));const database=join(dir,'daemon.sqlite');let store=new DaemonStore(database);let manager=new LocalAgentManager(store.agents,store.workspaces,dir,describe);
 store.workspaces.register({workspaceId:'workspace',repository:join(dir,'source'),commonDirectory:join(dir,'source','.git'),identity:'fixture',enabled:true});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const config=(kind='codex',mode='normal',path='none',id='agent')=>({registrationId:id,agentKind:kind,nativeCommand:{file:process.execPath,args:[fixtureProgram,kind,mode,path]},workspaceIds:['workspace']});
 return {dir,database,config,get store(){return store;},get manager(){return manager;},reopen(){store.close();store=new DaemonStore(database);manager=new LocalAgentManager(store.agents,store.workspaces,dir,describe);}};
}
test('both Agent entries are checked without claiming platform compatibility and repeated registration is stable',async t=>{
 const f=fixture(t);for(const kind of ['codex','claude']){const c=f.config(kind,'normal','none',kind);const a=await f.manager.register(c);assert.equal(a.probe.status,'entry_checked');assert.equal(a.probe.version,'1.2.3');assert.equal(a.probe.compatibility,'unverified');assert.deepEqual(await f.manager.register(c),a);}
 await assert.rejects(f.manager.register({...f.config('codex','normal','none','codex'),workspaceIds:['other']}),/registration_conflict/);
 const page=f.store.agents.list(null,1);assert.equal(page.items.length,1);assert.ok(!JSON.stringify(page).includes(process.execPath));assert.ok(!JSON.stringify(page).includes(fixtureProgram));assert.equal(f.store.agents.list(page.nextAfterRegistrationId,1).nextAfterRegistrationId,null);
});
test('probe failures keep sanitized diagnostics for bad output, missing contract and missing entry',async t=>{
 const f=fixture(t);
 for(const [mode,expected] of [['invalid','agent_version_unrecognized'],['missing','agent_entry_contract_missing']]){const a=await f.manager.register(f.config('codex',mode,'none',mode));assert.equal(a.probe.status,'unavailable');assert.equal(a.probe.diagnostic,expected);assert.ok(!JSON.stringify(a.probe).includes('private-fixture-output'));}
 const a=await f.manager.register({...f.config(),nativeCommand:{file:join(f.dir,'absent'),args:[]}});assert.equal(a.probe.diagnostic,'agent_entry_unavailable');
 const shell=await probeAgent({...f.config(),nativeCommand:{file:join(f.dir,'agent.cmd'),args:[]}},protocol('codex'),f.dir);assert.equal(shell.diagnostic,'agent_shell_launcher_unsupported');
});
test('Agent entry timeout is bounded and does not retain command output',async t=>{
 const f=fixture(t);const a=await f.manager.register(f.config('codex','hang'));assert.equal(a.probe.status,'unavailable');assert.equal(a.probe.diagnostic,'agent_probe_failed');
});
test('version changes within a probe cannot be reported as a stable entry',async t=>{
 const f=fixture(t);const version=join(f.dir,'version');writeFileSync(version,'1.2.3');const a=await f.manager.register(f.config('codex','change',version));assert.equal(a.probe.diagnostic,'agent_changed_during_probe');assert.equal(a.probe.status,'unavailable');
});
test('refresh advances revision on update and stale probe results cannot reactivate a disabled Agent',async t=>{
 const f=fixture(t);const version=join(f.dir,'version');writeFileSync(version,'1.2.3');const config=f.config('codex','normal',version);const a=await f.manager.register(config);
 const same=await f.manager.refresh('agent',a.revision);assert.equal(same.revision,1);writeFileSync(version,'1.2.4');const updated=await f.manager.refresh('agent',1);assert.equal(updated.revision,2);assert.equal(updated.probe.version,'1.2.4');
 const disabled=f.store.agents.disable('agent');assert.equal(disabled.revision,3);assert.throws(()=>f.store.agents.recordProbe('agent',2,updated.probe),/registration_changed/);await assert.rejects(f.manager.refresh('agent',2),/registration_changed/);
 f.reopen();assert.equal((await f.manager.register(config)).enabled,false);assert.equal((await f.manager.refresh('agent',3)).enabled,false);assert.equal(f.store.agents.disable('agent').revision,3);
});
test('registration requires active known workspaces and availability checks enforce task scope',async t=>{
 const f=fixture(t);await assert.rejects(f.manager.register({...f.config(),workspaceIds:['missing']}),/workspace_not_registered/);
 await f.manager.register(f.config());f.store.workspaces.register({workspaceId:'other',repository:join(f.dir,'other'),commonDirectory:join(f.dir,'other','.git'),identity:'other',enabled:true});
 f.store.workspaces.plan({taskId:'task',workspaceId:'other',sourceRef:'HEAD',baseCommit:'commit',directory:join(f.dir,'tree'),phase:'planned',diagnostic:null,gitDirectory:null});f.store.workspaces.transition('task','creating');f.store.workspaces.transition('task','ready');
 assert.throws(()=>f.store.agents.requireUsable('agent',1,'task'),/agent_workspace_denied/);f.store.workspaces.disable('workspace');await assert.rejects(f.manager.register(f.config('codex','normal','none','next')),/workspace_disabled/);
});
test('Agent schema upgrade preserves v3 workspaces and registration audit omits launcher arguments',async t=>{
 const f=fixture(t);const db=new DatabaseSync(f.database);db.exec('DROP TABLE agent_starts; DROP TABLE agent_registrations; DROP TABLE agent_audit; PRAGMA user_version=3;');db.close();f.reopen();assert.equal(f.store.workspaces.grant('workspace').enabled,true);
 await f.manager.register(f.config());const read=new DatabaseSync(f.database,{readOnly:true});assert.equal(read.prepare('PRAGMA user_version').get().user_version,8);assert.ok(!JSON.stringify(read.prepare('SELECT record FROM agent_audit').all()).includes(fixtureProgram));read.close();
});
test('sandbox result persists for its registration revision and is cleared by updates or disable',async t=>{
 const f=fixture(t),version=join(f.dir,'version');writeFileSync(version,'1.2.3');await f.manager.register(f.config('codex','normal',version));
 const passed=await f.manager.verifySandbox('agent',1,async()=>({status:'passed',diagnostic:null}));
 assert.equal(passed.probe.compatibility,'unverified');assert.equal(passed.revision,1);assert.equal(passed.sandboxCheck.registrationRevision,1);
 f.reopen();assert.equal(f.store.agents.get('agent').sandboxCheck.status,'passed');
 assert.equal(f.store.agents.list(null,1).items[0].sandboxCheck.status,'passed');
 assert.equal((await f.manager.refresh('agent',1)).sandboxCheck.status,'passed');
 writeFileSync(version,'1.2.4');assert.equal((await f.manager.refresh('agent',1)).sandboxCheck,undefined);
 await f.manager.verifySandbox('agent',2,async()=>({status:'passed',diagnostic:null}));
 assert.equal(f.store.agents.disable('agent').sandboxCheck,undefined);
 await assert.rejects(f.manager.verifySandbox('agent',3,async()=>{throw Error('must not run');}),/agent_disabled/);
});
test('failed, interrupted or obsolete diagnostic cannot preserve a previous passing receipt',async t=>{
 const f=fixture(t),version=join(f.dir,'version');writeFileSync(version,'1.2.3');await f.manager.register(f.config('codex','normal',version));
 const passed=()=>({status:'passed',diagnostic:null});await f.manager.verifySandbox('agent',1,async()=>passed());
 await assert.rejects(f.manager.verifySandbox('agent',1,async()=>{assert.equal(f.store.agents.get('agent').sandboxCheck,undefined);throw Error('interrupted');}),/interrupted/);
 assert.equal(f.store.agents.get('agent').sandboxCheck,undefined);
 const failed=await f.manager.verifySandbox('agent',1,async()=>({status:'failed',diagnostic:'sandbox_boundary_not_verified'}));
 assert.equal(failed.sandboxCheck.status,'failed');
 await assert.rejects(f.manager.verifySandbox('agent',1,async()=>{writeFileSync(version,'1.2.4');return passed();}),/registration_changed/);
 assert.equal(f.store.agents.get('agent').sandboxCheck,undefined);
 await assert.rejects(f.manager.verifySandbox('agent',2,async()=>{f.store.agents.disable('agent');return passed();}),/registration_changed/);
 assert.equal(f.store.agents.get('agent').sandboxCheck,undefined);
});
test('Claude requires explicit model consent, preserves existing proof when absent and binds its own scope',async t=>{
 const f=fixture(t);await f.manager.register(f.config('claude'));
 await assert.rejects(f.manager.verifySandbox('agent',1,async()=>{throw Error('must not run');}),/sandbox_probe_model_consent_required/);
 const result=await f.manager.verifySandbox('agent',1,async()=>({status:'passed',diagnostic:null}),true);
 assert.equal(result.sandboxCheck.scope,'claude_bash_sandbox_v1');f.reopen();assert.equal(f.store.agents.get('agent').sandboxCheck.status,'passed');
 await assert.rejects(f.manager.verifySandbox('agent',1,async()=>{throw Error('must not run');}),/sandbox_probe_model_consent_required/);
 assert.deepEqual(f.store.agents.get('agent').sandboxCheck,result.sandboxCheck);
 f.store.agents.recordSandboxCheck('agent',1,{...result.sandboxCheck,scope:'codex_command_sandbox_v3'});
 assert.equal(f.store.agents.get('agent').sandboxCheck,undefined);
});
test('reads reject stale diagnostic bindings preserved by older clients or another runtime',async t=>{
 const f=fixture(t);await f.manager.register(f.config());
 const checked=await f.manager.verifySandbox('agent',1,async()=>({status:'passed',diagnostic:null}));
 const db=new DatabaseSync(f.database);try{
 for(const patch of [{scope:'codex_command_sandbox_v1'},{scope:'codex_command_sandbox_v2'},{registrationRevision:2},{nativeVersion:'0.0.0'},{adapterVersion:'old'},{platform:'other'},{arch:'other'},{nodeVersion:'v0.0.0'}]){
  const record={...checked,sandboxCheck:{...checked.sandboxCheck,...patch}};
  db.prepare('UPDATE agent_registrations SET record=? WHERE registration_id=?').run(JSON.stringify(record),'agent');
  assert.equal(f.store.agents.get('agent').sandboxCheck,undefined);
  assert.equal(f.store.agents.list(null,1).items[0].sandboxCheck,undefined);
  assert.equal((await f.manager.register(f.config())).sandboxCheck,undefined);
 }
 }finally{db.close();}
});

test('unregister persists a permanent tombstone, blocks refresh, preserves workspace and sanitized audit',async t=>{
 const f=fixture(t),config=f.config();const registered=await f.manager.register(config);
 const removed=f.store.agents.unregister('agent',id=>f.store.executionStopped(id));
 assert.equal(removed.enabled,false);assert.ok(removed.removal.completedAt);assert.equal(removed.revision,3);
 assert.deepEqual(f.store.agents.unregister('agent',()=>{throw Error('must not inspect twice');}),removed);
 f.reopen();assert.deepEqual(await f.manager.register(config),removed);
 await assert.rejects(f.manager.register({...config,workspaceIds:['other']}),/registration_conflict/);
 await assert.rejects(f.manager.refresh('agent',removed.revision),/agent_removed/);
 assert.throws(()=>f.store.agents.recordProbe('agent',registered.revision,registered.probe),/registration_changed/);
 assert.throws(()=>f.store.agents.recordProbe('agent',removed.revision,registered.probe),/agent_removed/);
 assert.throws(()=>f.store.agents.beginSandboxCheck('agent',removed.revision),/agent_disabled/);
 assert.equal(f.store.workspaces.grant('workspace').enabled,true);
 assert.deepEqual(f.store.agents.list(null,64).items[0].removal,removed.removal);
 const db=new DatabaseSync(f.database,{readOnly:true});try{
  const audit=db.prepare('SELECT kind,record FROM agent_audit').all();assert.deepEqual(audit.map(r=>r.kind),['registered','removal_requested','removed']);
  assert.doesNotMatch(JSON.stringify(audit),/nativeCommand|agent-probe.mjs/);
 }finally{db.close();}
});
for(const state of ['accepted','unknown','rejected'])test(`unregister reconciles ${state} startup evidence and survives restart`,async t=>{
 const f=fixture(t),agent=await f.manager.register(f.config());
 const other=await f.manager.register(f.config('codex','normal','none','other'));
 f.store.workspaces.plan({taskId:'task',workspaceId:'workspace',sourceRef:'HEAD',baseCommit:'a'.repeat(40),directory:join(f.dir,'task'),phase:'planned',diagnostic:null,gitDirectory:null});
 f.store.workspaces.transition('task','creating');f.store.workspaces.transition('task','ready',null,join(f.dir,'git'));
 const now=Date.now(),scope={hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'};
 const command={protocolVersion:1,commandId:'start',scope,issuedAt:new Date(now-2000).toISOString(),expiresAt:new Date(now+(state==='rejected'?-1000:60000)).toISOString()};
 const request={command,taskId:'task',registrationId:'agent',expectedRevision:1,execution:{prompt:'fixture',allowedFiles:['out.txt'],executionTimeoutMs:60000,approvalWaitMs:1000}};
 f.store.acceptStart(command,{scope,stateDirectory:join(f.dir,'state')},now,'task',{registrationId:'agent',revision:1,snapshot:agent,request});
 if(state==='unknown'){f.store.claimStart(now);f.store.markLaunchUnknown('start',now);f.store.setStatus('host','execution_unknown');}
 const removed=f.store.agents.unregister('agent',id=>f.store.executionStopped(id));
 assert.equal(!!removed.removal.completedAt,state==='rejected');f.reopen();
 f.store.agents.reconcileRemovals(id=>f.store.executionStopped(id));assert.deepEqual(f.store.agents.get('agent'),removed);
 assert.deepEqual(f.store.agents.get('other'),other);
 assert.throws(()=>f.store.agents.requireUsable('agent',removed.revision,'task'),/agent_disabled/);
 if(state==='accepted'){f.store.claimStart(now);f.store.rejectBeforeLaunch('start',now);}
 if(state==='unknown'){assert.equal(f.store.startReceipt('start').status,'launch_unknown');f.store.setStatus('host','exit_recorded');}
 f.store.agents.reconcileRemovals(id=>f.store.executionStopped(id));
 assert.ok(f.store.agents.get('agent').removal.completedAt);assert.ok(f.store.agents.start('start'));assert.ok(f.store.workspaces.task('task'));
});

test('explicit enable rechecks the entry, persists failed diagnostics, requires current revision and never restores sandbox proof',async t=>{
 const f=fixture(t),version=join(f.dir,'version');writeFileSync(version,'1.2.3');await f.manager.register(f.config('codex','normal',version));
 await f.manager.verifySandbox('agent',1,async()=>({status:'passed',diagnostic:null}));f.manager.disable('agent');
 await assert.rejects(f.manager.enable('agent',1),/registration_changed/);
 writeFileSync(version,'1.2.4');const enabled=await f.manager.enable('agent',2);assert.equal(enabled.enabled,true);assert.equal(enabled.revision,3);assert.equal(enabled.probe.version,'1.2.4');assert.equal(enabled.sandboxCheck,undefined);
 assert.deepEqual(await f.manager.enable('agent',3),enabled);f.reopen();assert.deepEqual(f.store.agents.get('agent'),enabled);
 f.manager.disable('agent');writeFileSync(version,'invalid');const failed=await f.manager.enable('agent',4);assert.equal(failed.enabled,false);assert.equal(failed.revision,5);assert.equal(failed.probe.diagnostic,'agent_version_unrecognized');
 writeFileSync(version,'1.2.5');assert.equal((await f.manager.enable('agent',5)).enabled,true);
 f.store.agents.unregister('agent',()=>false);const removed=f.store.agents.get('agent');await assert.rejects(f.manager.enable('agent',removed.revision),/agent_removed/);
 assert.deepEqual(f.store.agents.get('agent'),removed);
});
test('a later disable supersedes queued enables even when the registration was already disabled',async t=>{
 const f=fixture(t);await f.manager.register(f.config());const disabled=f.manager.disable('agent');
 const first=f.manager.enable('agent',disabled.revision),second=f.manager.enable('agent',disabled.revision);
 const results=Promise.allSettled([first,second]);f.manager.disable('agent');
 for(const r of await results){assert.equal(r.status,'rejected');assert.match(r.reason.message,/registration_changed/);}
 assert.deepEqual(f.store.agents.get('agent'),disabled);
});
test('disable interrupts an in-flight entry check and prevents its late enable commit',async t=>{
 const f=fixture(t),version=join(f.dir,'version');writeFileSync(version,'1.2.3');await f.manager.register(f.config('codex','enable-hang',version));f.manager.disable('agent');writeFileSync(version,'hang');
 const pending=assert.rejects(f.manager.enable('agent',2),/registration_changed/);
 const {existsSync}=await import('node:fs');const deadline=Date.now()+3000;
 while(!existsSync(version+'.started')&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));
 assert.ok(existsSync(version+'.started'));f.manager.disable('agent');await pending;
 assert.equal(f.store.agents.get('agent').enabled,false);assert.equal(f.store.agents.get('agent').revision,2);
});
for(const mutation of ['workspace','unregister'])test(`enable rechecks ${mutation} after probing before commit`,async t=>{
 let change=false,f;f=fixture(t,kind=>{if(change){change=false;if(mutation==='workspace')f.store.workspaces.disable('workspace');else f.store.agents.unregister('agent',()=>false);}return protocol(kind);});
 await f.manager.register(f.config());f.manager.disable('agent');change=true;
 await assert.rejects(f.manager.enable('agent',2),mutation==='workspace'?/workspace_disabled/:/registration_changed|agent_removed/);
 assert.equal(f.store.agents.get('agent').enabled,false);
});
