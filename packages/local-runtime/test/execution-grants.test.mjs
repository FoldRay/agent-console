import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ExecutionGrantStore,executionGrantView} from '../src/execution-grants.ts';
const target={origin:'https://fleet.example.com',deviceId:'device',teamId:'team',ownerSubject:'owner'};
const roots=[{workspaceId:'work',directory:'/private/work',identity:'private-inode',grantIdentity:'private-git'}];
const input={registrationId:'agent',agentRevision:1,expectedRevision:0,workspaceIds:['work']};
test('execution grant CAS survives independent handles and restart without reviving old authorization',t=>{
 const directory=mkdtempSync(join(tmpdir(),'fleet-execution-grant-')),path=join(directory,'grants.sqlite');let a=new ExecutionGrantStore(path),b=new ExecutionGrantStore(path);
 t.after(()=>{a.close();b.close();rmSync(directory,{recursive:true,force:true});});
 const grant=a.authorize(input,target,roots);assert.equal(grant.revision,1);
 assert.throws(()=>b.authorize(input,target,roots),/execution_revision_conflict/);
 assert.equal(b.revoke('agent',1).revision,2);assert.throws(()=>a.authorize({...input,expectedRevision:1},target,roots),/execution_revision_conflict/);
 a.close();a=new ExecutionGrantStore(path);assert.equal(a.get('agent').enabled,false);assert.equal(a.revoke('agent',2).revision,2);
 const newer=a.authorize({...input,expectedRevision:2},target,roots);assert.equal(newer.revision,3);assert.equal(newer.enabled,true);
 assert.doesNotMatch(JSON.stringify(executionGrantView(newer)),/private-|\/private|roots/);assert.equal(executionGrantView(newer).scope,'local_execution_authorization');
 assert.throws(()=>a.revoke('agent',2),/execution_revision_conflict/);assert.throws(()=>b.revoke('missing',1),/execution_grant_not_found/);
});
for(const invalid of [false,true])test(`single-start authorization migration ${invalid?'rolls back invalid ownership':'retains history and current pointer'}`,t=>{
 const dir=mkdtempSync(join(tmpdir(),'fleet execution migration ')),path=join(dir,'db.sqlite'),store=new ExecutionGrantStore(path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const selection={taskId:'task',registrationId:'agent',workspaceId:'work',grantRevision:1};store.bindTask(selection,target,1,'HEAD');
 const start={taskId:'task',registrationId:'agent',expectedRevision:1,command:{protocolVersion:1,commandId:'command',scope:{hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'},issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()},execution:{prompt:'Run',allowedFiles:['result.md'],executionTimeoutMs:60000,approvalWaitMs:1000}};store.bindStart('task',start);
 const db=new DatabaseSync(path);db.exec('DROP TABLE execution_attempts; PRAGMA user_version=0');if(invalid)db.exec("UPDATE execution_tasks SET record=json_set(record,'$.start.taskId','other')");
 if(invalid){assert.throws(()=>new ExecutionGrantStore(path),/execution_scope_mismatch/);assert.equal(db.prepare('PRAGMA user_version').get().user_version,0);assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='execution_attempts'").get(),undefined);}
 else{const reopened=new ExecutionGrantStore(path);try{assert.deepEqual(reopened.taskForCommand('command').start,start);assert.equal(reopened.attempts('task',null,64).items.length,1);assert.equal(db.prepare('PRAGMA user_version').get().user_version,2);}finally{reopened.close();}}
 db.close();
});
test('future execution authorization schema rejects without modifying it',()=>{
 const dir=mkdtempSync(join(tmpdir(),'fleet execution future ')),path=join(dir,'db.sqlite'),db=new DatabaseSync(path);try{db.exec('PRAGMA user_version=99');assert.throws(()=>new ExecutionGrantStore(path),/execution_store_incompatible/);assert.equal(db.prepare('PRAGMA user_version').get().user_version,99);}finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test('authorization limits are atomic and invalid roots cannot persist a partially scoped grant',()=>{
 const store=new ExecutionGrantStore(':memory:');try{
 assert.throws(()=>store.authorize(input,target,[]),/execution_workspace_denied/);assert.deepEqual(store.all(),[]);
 for(let i=0;i<64;i++)store.authorize({...input,registrationId:'agent-'+i},target,roots);
 assert.throws(()=>store.authorize(input,target,roots),/execution_grant_limit/);assert.equal(store.all().length,64);
 assert.equal(store.revoke('agent-0',1).enabled,false);assert.equal(store.authorize({...input,registrationId:'agent-0',expectedRevision:2},target,roots).enabled,true);
 }finally{store.close();}
});
test('tool policy changes advance grant revision without rewriting bound Task or Attempt policy',t=>{
 const directory=mkdtempSync(join(tmpdir(),'fleet tool grant ')),path=join(directory,'grants.sqlite');let store=new ExecutionGrantStore(path);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 assert.equal(store.authorize(input,target,roots).toolProfile,undefined);
 const selection={taskId:'task',registrationId:'agent',workspaceId:'work',grantRevision:1};store.bindTask(selection,target,1,'HEAD');
 const start={taskId:'task',registrationId:'agent',expectedRevision:1,command:{protocolVersion:1,commandId:'command',scope:{hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'},issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()},execution:{prompt:'Run',allowedFiles:['result.md'],executionTimeoutMs:60000,approvalWaitMs:1000}};
 assert.throws(()=>store.bindStart('task',{...start,execution:{...start.execution,toolProfile:'workspace_development_v1'}}),/execution_tool_profile_mismatch/);
 assert.equal(store.task('task').start,null);store.bindStart('task',start);
 const updated=store.authorize({...input,expectedRevision:1,toolProfile:'fixed_files_v1'},target,roots);assert.equal(updated.revision,2);
 assert.equal(executionGrantView(updated).toolProfile,'fixed_files_v1');
 assert.throws(()=>store.authorize({...input,expectedRevision:1,toolProfile:'workspace_development_v1'},target,roots),/execution_revision_conflict/);
 assert.throws(()=>store.bindTask({...selection,toolProfile:'workspace_development_v1'},target,1,'HEAD'),/execution_task_conflict/);
 store.close();store=new ExecutionGrantStore(path);
 assert.equal(store.get('agent').toolProfile,'fixed_files_v1');assert.deepEqual(store.taskForCommand('command').selection,selection);assert.deepEqual(store.attempt('task','attempt'),start);
});

test('replacing an interactive grant with an ordinary grant withdraws terminal access',()=>{
 const store=new ExecutionGrantStore(':memory:');
 try {
   assert.equal(store.authorize({...input,interactiveTerminal:true},target,roots).interactiveTerminal,true);
   store.authorize({...input,expectedRevision:1},target,roots);
   assert.equal(store.get(input.registrationId).interactiveTerminal,undefined);
 } finally {store.close();}
});

test('explicit withdrawal supersedes automatic invalidation after an agent update',()=>{
 const store=new ExecutionGrantStore(':memory:');
 try {
   store.authorize({...input,interactiveTerminal:true},target,roots);
   const stale=store.revoke('agent',1,'execution_authorization_changed');
   const withdrawn=store.revoke('agent',stale.revision);
   assert.equal(withdrawn.diagnostic,'execution_revoked');
   assert.equal(withdrawn.revision,stale.revision+1);
   assert.deepEqual(store.revoke('agent',withdrawn.revision),withdrawn);
   assert.deepEqual(store.revoke('agent',withdrawn.revision,'execution_authorization_changed'),withdrawn);
 }finally{store.close();}
});
