import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {DaemonStore,ArtifactStaging} from '../src/index.ts';
import {parseRegisteredStart} from '@agent-console/contracts';
function fixture(t){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'fleet recovery '))),path=join(root,'daemon.sqlite'),work=join(root,'work');mkdirSync(work);let store=new DaemonStore(path);
 t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
 store.workspaces.register({workspaceId:'workspace',repository:root,commonDirectory:join(root,'.git'),identity:'fixture',enabled:true});
 store.workspaces.plan({taskId:'task',workspaceId:'workspace',sourceRef:'HEAD',baseCommit:'a'.repeat(40),directory:work,phase:'planned',diagnostic:null,gitDirectory:null});store.workspaces.transition('task','creating');store.workspaces.transition('task','ready',null,join(root,'git'));
 const snapshot=store.agents.register({registrationId:'agent',agentKind:'codex',nativeCommand:{file:process.execPath,args:[]},workspaceIds:['workspace']},{status:'entry_checked',compatibility:'unverified',version:'fixture',adapterVersion:'fixture',resolvedFile:process.execPath,fingerprint:'fingerprint',diagnostic:null,checkedAt:new Date().toISOString()});
 const initial=parseRegisteredStart({taskId:'task',registrationId:'agent',expectedRevision:1,command:{protocolVersion:1,commandId:'first',scope:{hostInstanceId:'first-host',attemptId:'first-attempt',sessionBindingId:'first-binding'},issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+300000).toISOString()},execution:{prompt:'work',allowedFiles:['result.md'],outputs:[],executionTimeoutMs:300000,approvalWaitMs:2000}});
 const plan=input=>({scope:input.command.scope,stateDirectory:join(root,input.command.commandId)});
 const binding=input=>({registrationId:'agent',revision:1,snapshot,request:input});
 store.acceptStart(initial.command,plan(initial),Date.now(),'task',binding(initial));store.claimStart(Date.now());
 const events=[{seq:1,type:'host.started',...initial.command.scope},{seq:2,type:'session.bound',nativeSessionId:'original-session'},{seq:3,type:'execution.ended',status:'failed'},{seq:4,type:'native.exited',code:0,signal:null,turnEndObserved:true}];
 const stop=(edit=e=>e)=>{const page=edit(structuredClone(events));store.ingest(initial.command.scope.hostInstanceId,{events:page,nextSeq:page.length,lastSeq:page.length});store.setStatus(initial.command.scope.hostInstanceId,'exit_recorded');store.reconcileStarts(Date.now());};
 writeFileSync(join(work,'result.md'),'original partial');const staging=new ArtifactStaging(join(root,'staging'));
 const preserved=()=>staging.collect({taskId:'task',attemptId:'first-attempt',workspace:work,outputs:[],exit:{attemptId:'first-attempt',observation:'exit_recorded'}});
 const next=(id='second')=>parseRegisteredStart({...initial,command:{...initial.command,commandId:id,scope:{hostInstanceId:id+'-host',attemptId:id+'-attempt',sessionBindingId:id+'-binding'}},recovery:{priorCommandId:'first',priorAttemptId:'first-attempt',nativeSessionId:'original-session'},execution:{...initial.execution,prompt:'Continue remaining work'}});
 const accept=(input,proof)=>store.acceptStart(input.command,plan(input),Date.now(),'task',binding(input),proof);
 return {root,path,work,initial,snapshot,plan,binding,events,stop,next,accept,preserved,staging,get store(){return store;},reopen(){store.close();store=new DaemonStore(path);}};
}
test('same Task resumes with immutable history, isolated event cursors and one current Attempt across restart',t=>{
 const f=fixture(t);f.stop();const next=f.next(),manifest=f.preserved();assert.equal(f.accept(next,manifest).status,'accepted');f.reopen();
 assert.equal(f.store.inspectTask('task').start.commandId,'second');assert.equal(f.store.inspectTask('task','first-attempt').start.commandId,'first');
 assert.equal(f.store.taskEvents('task','first-attempt',0,64).events.length,4);assert.equal(f.store.taskEvents('task','second-attempt',0,64).events.length,0);
 const firstPage=f.store.taskAttempts('task',null,1);assert.equal(firstPage.items[0].commandId,'first');assert.equal(firstPage.nextAfterAttemptId,'first-attempt');
 const secondPage=f.store.taskAttempts('task',firstPage.nextAfterAttemptId,1);assert.equal(secondPage.items[0].preservedCollectionId,manifest.collectionId);assert.equal(secondPage.nextAfterAttemptId,null);
 assert.equal(f.accept(next,manifest).commandId,'second');assert.throws(()=>f.accept({...next,execution:{...next.execution,prompt:'different'}},manifest),/protocol_conflict/);
 assert.equal(f.store.taskAttempts('task').items.length,2);assert.equal(f.store.workspaces.taskForStart('first'),'task');
 assert.throws(()=>f.store.taskEvents('task','foreign-attempt',0,64),/scope_mismatch/);
});
test('two database connections competing for the same predecessor accept exactly one continuation',t=>{
 const f=fixture(t);f.stop();const other=new DaemonStore(f.path);t.after(()=>other.close());const a=f.next('a'),b=f.next('b'),manifest=f.preserved();
 assert.equal(f.accept(a,manifest).status,'accepted');assert.equal(other.acceptStart(b.command,f.plan(b),Date.now(),'task',f.binding(b),manifest).reason,'recovery_predecessor_changed');
 assert.equal(other.inspectTask('task').start.commandId,'a');assert.equal(other.taskAttempts('task').items.length,2);
});
for(const kind of ['not-stopped','wrong-session','wrong-attempt','successful','missing-exit','cancelled','disabled','changed-contract','changed-tool-profile','missing-files','unreadable-files','deadline'])test(`recovery rejects ${kind} without changing current binding`,t=>{
 const f=fixture(t);if(kind!=='not-stopped')f.stop(events=>kind==='successful'?events.map(e=>e.type==='execution.ended'?{...e,status:'completed'}:e):kind==='missing-exit'?events.slice(0,3):events);
 let next=f.next(),manifest=f.preserved();
 if(kind==='wrong-session')next.recovery.nativeSessionId='foreign';if(kind==='wrong-attempt')next.recovery.priorAttemptId='foreign';
 if(kind==='cancelled')f.store.requestTaskCancellation('task','cancel');if(kind==='disabled')f.store.agents.disable('agent');
 if(kind==='changed-tool-profile')next.execution.toolProfile='workspace_development_v1';
 if(kind==='changed-contract')next.execution.allowedFiles.push('other.txt');if(kind==='missing-files')manifest=undefined;
 if(kind==='unreadable-files')manifest={...manifest,files:[],issues:[{path:'result.md',required:true,code:'read_failed'}]};
 if(kind==='deadline'){assert.throws(()=>f.store.verifyRecovery(next,Date.now()+400000),/deadline_expired/);return;}
 if(kind==='cancelled')assert.equal(f.accept(next,manifest).reason,'cancelled_before_launch');else assert.throws(()=>f.accept(next,manifest));
 assert.equal(f.store.inspectTask('task').start.commandId,'first');assert.equal(f.store.taskAttempts('task').items.length,1);
});
for(const stage of ['preflight','expired'])test(`unused recovery ${stage} preserves history and restores predecessor so a new command can retry`,t=>{
 const f=fixture(t);f.stop();const next=f.next(),manifest=f.preserved();f.accept(next,manifest);
 if(stage==='preflight'){f.store.claimStart(Date.now());f.store.rejectBeforeLaunch(next.command.commandId,Date.now());}
 else f.store.claimStart(Date.parse(next.command.expiresAt));
 assert.equal(f.store.inspectTask('task').start.commandId,'first');assert.equal(f.store.taskAttempts('task').items[1].receipt.status,'rejected');
 assert.equal(f.accept(next,manifest).status,'rejected');assert.equal(f.accept(f.next('third'),manifest).status,'accepted');
});
test('admission persistence failure rolls back current pointer, history and new host together',t=>{
 const f=fixture(t);f.stop();const db=new DatabaseSync(f.path);t.after(()=>db.close());db.exec("CREATE TRIGGER fail_recovery BEFORE INSERT ON start_journal WHEN NEW.command_id='second' BEGIN SELECT RAISE(ABORT,'fixture'); END;");
 assert.throws(()=>f.accept(f.next(),f.preserved()));assert.equal(f.store.inspectTask('task').start.commandId,'first');assert.equal(f.store.taskAttempts('task').items.length,1);assert.equal(f.store.hosts().length,1);assert.equal(f.store.startReceipt('second'),null);
});
test('schema4 migration backfills real bindings atomically and keeps old events readable',t=>{
 const f=fixture(t);f.stop();const db=new DatabaseSync(f.path);db.exec('DROP TABLE task_attempts; PRAGMA user_version=4');db.close();f.reopen();
 assert.equal(f.store.taskAttempts('task').items[0].attemptId,'first-attempt');assert.equal(f.store.taskEvents('task','first-attempt',0,64).events.length,4);
 const check=new DatabaseSync(f.path,{readOnly:true});assert.equal(check.prepare('PRAGMA user_version').get().user_version,8);check.close();f.reopen();assert.equal(f.store.taskAttempts('task').items.length,1);
});
test('invalid legacy binding aborts migration without advancing schema or leaving partial history',t=>{
 const f=fixture(t);f.stop();const db=new DatabaseSync(f.path);t.after(()=>db.close());
 db.exec("DROP TABLE task_attempts; PRAGMA user_version=4; UPDATE start_commands SET receipt=json_remove(receipt,'$.scope.attemptId') WHERE command_id='first';");
 assert.throws(()=>new DaemonStore(f.path));
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,4);
 assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_attempts'").get(),undefined);
 assert.equal(db.prepare('SELECT count(*) AS n FROM received_events').get().n,4);
});
test('queued recovery rechecks cancellation and the original deadline before launch',t=>{
 const f=fixture(t);f.stop();const next=f.next();f.accept(next,f.preserved());
 assert.equal(f.store.verifyRecovery(next,Date.now(),true).deadline,Date.parse(f.initial.command.issuedAt)+300000);
 assert.throws(()=>f.store.verifyRecovery(next,Date.parse(f.initial.command.issuedAt)+300000,true),/recovery_deadline_expired/);
 f.store.requestTaskCancellation('task','cancel-after-admission');
 assert.throws(()=>f.store.verifyRecovery(next,Date.now(),true),/recovery_cancelled/);
 assert.equal(f.store.claimStart(Date.now()),undefined);
 assert.equal(f.store.startReceipt('second').status,'rejected');
 assert.equal(f.store.taskAttempts('task').items.length,2);
});
