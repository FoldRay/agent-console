import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {DaemonStore} from '../src/daemon-store.ts';
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'fleet-task-management-')),path=join(dir,'daemon.sqlite');let store=new DaemonStore(path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,get store(){return store;},reopen(){store.close();store=new DaemonStore(path);}};}
function task(f,id='task',workspace='workspace'){
 f.store.workspaces.register({workspaceId:workspace,repository:join(f.dir,workspace),commonDirectory:join(f.dir,workspace,'.git'),identity:'private-root-identity',enabled:true});
 f.store.workspaces.plan({taskId:id,workspaceId:workspace,sourceRef:'HEAD',baseCommit:'a'.repeat(40),directory:join(f.dir,'private-'+id),phase:'planned',diagnostic:null,gitDirectory:null});f.store.workspaces.transition(id,'creating');f.store.workspaces.transition(id,'ready',null,join(f.dir,'private-git-'+id));
}
function start(f,id='task',claim=true){const now=Date.now(),scope={hostInstanceId:'host-'+id,attemptId:'attempt-'+id,sessionBindingId:'binding-'+id};const command={protocolVersion:1,commandId:'command-'+id,scope,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString()};f.store.acceptStart(command,{scope,stateDirectory:join(f.dir,id+'-state'),prompt:'PRIVATE_PROMPT'},now,id);if(claim)f.store.claimStart(now);return scope;}
const page=(f,extra={})=>f.store.taskPage({workspaceId:null,registrationId:null,afterTaskId:null,limit:32,...extra});

test('task metadata pages sort/filter and contain no local path, prompt, or native invocation',t=>{
 const f=fixture(t);for(const id of ['c','a','b'])task(f,id,id==='b'?'other':'workspace');start(f,'a');
 const a=page(f,{limit:1});assert.deepEqual(a.items.map(t=>t.taskId),['a']);assert.equal(a.nextAfterTaskId,'a');
 assert.deepEqual(page(f,{afterTaskId:'a'}).items.map(t=>t.taskId),['b','c']);assert.equal(page(f,{afterTaskId:'z'}).nextAfterTaskId,null);
 assert.deepEqual(page(f,{workspaceId:'workspace'}).items.map(t=>t.taskId),['a','c']);assert.deepEqual(page(f,{registrationId:'unknown'}).items,[]);
 assert.equal(a.items[0].start.attemptId,'attempt-a');assert.doesNotMatch(JSON.stringify(a),/PRIVATE|private-|stateDirectory|nativeCommand|baseCommit/);
 assert.throws(()=>page(f,{limit:65}),/invalid_limit/);assert.equal(page(f).stateSource,'local_daemon');
});
test('durable cancellation deduplicates by Task, blocks delayed starts and survives reopen',t=>{
 const f=fixture(t);task(f);const first=f.store.requestTaskCancellation('task','request');assert.equal(first.status,'stopped');
 f.reopen();assert.deepEqual(f.store.requestTaskCancellation('task','different-request'),first);assert.deepEqual(f.store.inspectTask('task').cancellation,first);
 start(f);assert.equal(f.store.startReceipt('command-task').reason,'cancelled_before_launch');assert.equal(f.store.hosts().length,0);
 assert.throws(()=>f.store.requestTaskCancellation('missing','bad'),/task_not_found/);assert.equal(f.store.cancellation('missing'),null);
});
test('cancellation persistence failure rolls back the admission tombstone and pending start rejection',t=>{
 const f=fixture(t);task(f);start(f,'task',false);const db=new DatabaseSync(f.path);t.after(()=>db.close());
 db.exec("CREATE TRIGGER fail_cancel BEFORE INSERT ON task_cancel_requests BEGIN SELECT RAISE(ABORT,'fixture'); END;");
 assert.throws(()=>f.store.requestTaskCancellation('task','request'));assert.equal(f.store.startReceipt('command-task').status,'accepted');assert.equal(db.prepare('SELECT count(*) AS n FROM task_cancellations').get().n,0);assert.equal(f.store.cancellation('task'),null);
});
test('unclaimed starts stop atomically; claimed or unknown executions never stop on acceptance or acknowledgement',t=>{
 const f=fixture(t);task(f);start(f,'task',false);assert.equal(f.store.requestTaskCancellation('task','request').status,'stopped');assert.equal(f.store.claimStart(Date.now()),undefined);
 task(f,'active');const scope=start(f,'active');f.store.setStatus(scope.hostInstanceId,'execution_unknown');
 const request=f.store.requestTaskCancellation('active','active-cancel');assert.equal(request.status,'pending');f.store.reconcileTaskCancellations();assert.equal(f.store.cancellation('active').status,'pending');
 const now=Date.now(),claim=f.store.claimTaskCancellation(scope.hostInstanceId,now);assert.equal(claim.attempts,1);assert.equal(f.store.claimTaskCancellation(scope.hostInstanceId,now),null);
 f.reopen();assert.equal(f.store.claimTaskCancellation(scope.hostInstanceId,now),null);f.store.cancellationDelivered('active',false);assert.equal(f.store.cancellation('active').diagnostic,'cancellation_delivery_unconfirmed');
 assert.equal(f.store.claimTaskCancellation(scope.hostInstanceId,now+1001).cancellationId,'active-cancel');f.store.cancellationDelivered('active',true);assert.equal(f.store.claimTaskCancellation(scope.hostInstanceId,now+60000),null);
 f.store.reconcileTaskCancellations();assert.equal(f.store.cancellation('active').status,'acknowledged');
 f.store.setStatus(scope.hostInstanceId,'exit_recorded');f.store.reconcileTaskCancellations();assert.equal(f.store.cancellation('active').status,'stopped');assert.equal(page(f,{afterTaskId:null}).items.find(t=>t.taskId==='active').cancellation.status,'stopped');
});
test('a preflight rejection proves an unused claim stopped even when it removed the Task/start binding',t=>{
 const f=fixture(t);task(f);start(f);f.store.requestTaskCancellation('task','request');f.store.rejectBeforeLaunch('command-task',Date.now());assert.equal(f.store.inspectTask('task').start,null);
 f.store.reconcileTaskCancellations();assert.equal(f.store.cancellation('task').status,'stopped');
});
