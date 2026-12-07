import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { DaemonStore } from '../src/index.ts';
const now=Date.parse('2026-09-17T00:00:00.000Z');
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'fleet-start-store-'));const path=join(dir,'daemon.sqlite');let store=new DaemonStore(path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,get store(){return store;},reopen(){store.close();store=new DaemonStore(path);}};}
function input(dir,suffix='1'){
 const scope={hostInstanceId:'host-'+suffix,attemptId:'attempt-'+suffix,sessionBindingId:'binding-'+suffix};
 return {command:{protocolVersion:1,commandId:'start-'+suffix,scope,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+10000).toISOString()},plan:{scope,stateDirectory:join(dir,'state-'+suffix),prompt:'original'}};
}
test('duplicate start returns durable receipt even after expiry; changed payload conflicts',t=>{
 const f=fixture(t);const {command,plan}=input(f.dir);const r=f.store.acceptStart(command,plan,now);f.reopen();
 assert.deepEqual(f.store.acceptStart(command,plan,now+20000),r);assert.throws(()=>f.store.acceptStart(command,{...plan,prompt:'changed'},now),/protocol_conflict/);assert.equal(f.store.hosts().length,1);
});
test('first expired and future commands reject without reserving capacity',t=>{
 const f=fixture(t);const {command,plan}=input(f.dir);assert.equal(f.store.acceptStart(command,plan,now+10000).reason,'command_expired');
 assert.equal(f.store.acceptStart({...command,commandId:'future'},plan,now-1).reason,'command_not_yet_valid');assert.equal(f.store.hosts().length,0);assert.equal(f.store.claimStart(now),undefined);
});
test('busy or unknown executions reserve the single slot and cannot be replaced by another command',t=>{
 const f=fixture(t);const a=input(f.dir),b=input(f.dir,'2');f.store.acceptStart(a.command,a.plan,now);f.store.claimStart(now);f.store.setStatus(a.plan.scope.hostInstanceId,'execution_unknown');f.store.reconcileStarts(now);
 assert.equal(f.store.startReceipts()[0].status,'launch_unknown');assert.equal(f.store.acceptStart(b.command,b.plan,now).reason,'capacity_busy');
 assert.equal(f.store.acceptStart({...a.command,commandId:'alternate'},a.plan,now).reason,'attempt_or_host_already_bound');assert.equal(f.store.claimStart(now),undefined);
});
test('acceptance journal failure rolls back both host registration and start intent',t=>{
 const f=fixture(t);const {command,plan}=input(f.dir);const db=new DatabaseSync(f.path);db.exec("CREATE TRIGGER fail_accept BEFORE INSERT ON start_journal BEGIN SELECT RAISE(ABORT,'fixture'); END;");
 assert.throws(()=>f.store.acceptStart(command,plan,now));assert.equal(f.store.hosts().length,0);assert.equal(f.store.startReceipts().length,0);assert.equal(db.prepare('select count(*) as n from start_intents').get().n,0);db.close();
});
test('unclaimed admission survives reopen; claimed intent is never reclaimed and keeps original plan',t=>{
 const f=fixture(t);const {command,plan}=input(f.dir);f.store.acceptStart(command,plan,now);plan.prompt='mutated';f.reopen();
 assert.equal(f.store.claimStart(now).plan.prompt,'original');f.reopen();assert.equal(f.store.claimStart(now),undefined);assert.equal(f.store.startReceipts()[0].status,'launching');
});
test('expiry before claim releases only unused reservation and allows a fresh command',t=>{
 const f=fixture(t);const {command,plan}=input(f.dir);f.store.acceptStart(command,plan,now);assert.equal(f.store.claimStart(now+10000),undefined);
 assert.equal(f.store.startReceipts()[0].reason,'expired_before_launch');assert.equal(f.store.hosts().length,0);
 assert.equal(f.store.acceptStart({...command,commandId:'renewed',expiresAt:new Date(now+30000).toISOString()},plan,now+10000).status,'accepted');
});
test('an observed Session is needed for running and collected exit releases capacity',t=>{
 const f=fixture(t);const a=input(f.dir),b=input(f.dir,'2');f.store.acceptStart(a.command,a.plan,now);f.store.claimStart(now);f.store.setStatus(a.plan.scope.hostInstanceId,'attached');f.store.reconcileStarts(now);assert.equal(f.store.startReceipts()[0].status,'launching');
 f.store.ingest(a.plan.scope.hostInstanceId,{events:[{seq:1,type:'host.started',...a.plan.scope},{seq:2,type:'session.bound',nativeSessionId:'native'}],nextSeq:2,lastSeq:2});f.store.reconcileStarts(now);assert.equal(f.store.startReceipts()[0].status,'running');
 f.store.setStatus(a.plan.scope.hostInstanceId,'exit_recorded');f.store.reconcileStarts(now);assert.equal(f.store.startReceipts()[0].status,'exit_recorded');assert.equal(f.store.acceptStart(b.command,b.plan,now).status,'accepted');
});
test('migration from daemon schema v1 preserves registrations and collection cursor',t=>{
 const f=fixture(t);const a=input(f.dir);f.store.registerAll([a.plan]);const db=new DatabaseSync(f.path);db.exec('DROP TABLE start_journal; DROP TABLE start_intents; DROP TABLE start_commands; PRAGMA user_version=1;');db.close();
 f.reopen();assert.equal(f.store.hosts()[0].scope.hostInstanceId,a.plan.scope.hostInstanceId);assert.equal(f.store.hosts()[0].cursor,0);assert.deepEqual(f.store.startReceipts(),[]);
});
test('a newly discovered active host blocks an unclaimed start instead of oversubscribing capacity',t=>{
 const f=fixture(t);const a=input(f.dir),b=input(f.dir,'2');f.store.acceptStart(a.command,a.plan,now);f.store.registerAll([b.plan]);
 assert.equal(f.store.claimStart(now),undefined);assert.equal(f.store.startReceipts()[0].reason,'capacity_changed_before_launch');assert.equal(f.store.claimStart(now),undefined);
});
test('fresh starts cannot bind a new native Session to an already used session binding',t=>{
 const f=fixture(t);const a=input(f.dir),b=input(f.dir,'2');f.store.acceptStart(a.command,a.plan,now);f.store.setStatus(a.plan.scope.hostInstanceId,'exit_recorded');
 b.command.scope.sessionBindingId=a.command.scope.sessionBindingId;
 assert.equal(f.store.acceptStart(b.command,b.plan,now).reason,'session_binding_already_used');
});
function preparedTask(f) {
 f.store.workspaces.register({workspaceId:'w',repository:join(f.dir,'repo'),commonDirectory:join(f.dir,'repo','.git'),identity:'fixture',enabled:true});
 f.store.workspaces.plan({taskId:'task',workspaceId:'w',sourceRef:'HEAD',baseCommit:'a'.repeat(40),directory:join(f.dir,'task'),phase:'planned',diagnostic:null,gitDirectory:null});
 f.store.workspaces.transition('task','creating');f.store.workspaces.transition('task','ready',null,join(f.dir,'git'));
}
test('cancellation tombstone survives restart and rejects a delayed first start',t=>{
 const f=fixture(t);preparedTask(f);assert.equal(f.store.cancelPending('task'),true);f.reopen();const a=input(f.dir);
 assert.equal(f.store.acceptStart(a.command,a.plan,now,'task').reason,'cancelled_before_launch');assert.equal(f.store.claimStart(now),undefined);assert.equal(f.store.hosts().length,0);
});
test('cancellation releases only an unclaimed start; a claimed execution keeps its slot',t=>{
 const f=fixture(t);preparedTask(f);const a=input(f.dir);f.store.acceptStart(a.command,a.plan,now,'task');
 assert.equal(f.store.cancelPending('task'),true);assert.equal(f.store.claimStart(now),undefined);assert.equal(f.store.startReceipt(a.command.commandId).reason,'cancelled_before_launch');assert.equal(f.store.hosts()[0].status,'exit_recorded');
});
test('cancelling claimed work records intent without declaring it stopped',t=>{
 const f=fixture(t);preparedTask(f);const a=input(f.dir);f.store.acceptStart(a.command,a.plan,now,'task');f.store.claimStart(now);
 assert.equal(f.store.cancelPending('task'),false);assert.notEqual(f.store.hosts()[0].status,'exit_recorded');const b=input(f.dir,'next');assert.equal(f.store.acceptStart(b.command,b.plan,now).reason,'capacity_busy');
});

test('preflight rejection releases only a provably unused claim and preserves contradictory evidence',t=>{
 const f=fixture(t),a=input(f.dir),b=input(f.dir,'2');
 f.store.acceptStart(a.command,a.plan,now);f.store.claimStart(now);f.store.rejectBeforeLaunch(a.command.commandId,now);
 assert.equal(f.store.startReceipt(a.command.commandId).status,'rejected');assert.equal(f.store.hosts().length,0);
 assert.equal(f.store.acceptStart(b.command,b.plan,now).status,'accepted');f.store.claimStart(now);
 f.store.ingest(b.plan.scope.hostInstanceId,{events:[{seq:1,type:'host.started',...b.plan.scope}],nextSeq:1,lastSeq:1});
 f.store.rejectBeforeLaunch(b.command.commandId,now);assert.equal(f.store.startReceipt(b.command.commandId).status,'launch_unknown');assert.equal(f.store.hosts().length,1);
 f.reopen();assert.equal(f.store.startReceipt(a.command.commandId).status,'rejected');assert.equal(f.store.startReceipt(b.command.commandId).reason,'unexpected_execution_evidence');
});

test('only confirmed independent stop releases capacity, while its gap and pending cancellation survive restart',t=>{
 const f=fixture(t);preparedTask(f);const a=input(f.dir),host=a.command.scope.hostInstanceId;
 f.store.acceptStart(a.command,a.plan,now,'task');f.store.claimStart(now);
 f.store.ingestWindow(host,{protocolVersion:1,scope:a.command.scope,afterSeq:0,nextSeq:2,lastSeq:2,events:[{seq:1,type:'host.started',...a.command.scope}]},undefined,now);
 f.store.setStatus(host,'needs_attention','observation_gap');f.store.claimSourceRepair(host,now+601000);const stop=f.store.ensureObservationStop(host,now+601000);
 const receipt={protocolVersion:1,scope:a.command.scope,stopId:stop.stopId,reason:'observation_failure',acceptedAt:new Date(now+601000).toISOString(),stoppedAt:null};
 f.store.receiveObservationStop(host,receipt);assert.equal(f.store.executionStopped(host),false);
 const b=input(f.dir,'2');assert.equal(f.store.acceptStart(b.command,b.plan,now).reason,'capacity_busy');
 assert.equal(f.store.requestTaskCancellation('task','cancel').status,'pending');f.store.reconcileTaskCancellations();assert.equal(f.store.cancellation('task').status,'pending');
 f.store.receiveObservationStop(host,{...receipt,stoppedAt:new Date(now+602000).toISOString()});f.reopen();
 assert.equal(f.store.executionStopped(host),true);assert.equal(f.store.inspectTask('task').host.executionStopped,true);
 f.store.reconcileTaskCancellations();assert.equal(f.store.cancellation('task').status,'stopped');assert.equal(f.store.hosts()[0].status,'needs_attention');
 const c=input(f.dir,'3');assert.equal(f.store.acceptStart(c.command,c.plan,now).status,'accepted');assert.equal(f.store.claimStart(now).plan.scope.hostInstanceId,c.command.scope.hostInstanceId);
 assert.equal(f.store.sourceCollection(host).repair.phase,'exhausted');assert.equal(f.store.hosts().find(h=>h.scope.hostInstanceId===host).cursor,1);
});
