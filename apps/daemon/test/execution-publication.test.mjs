import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,renameSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DaemonStore} from '@agent-console/local-runtime';
import {ExecutionPublication} from '../src/execution-publication.ts';
function fixture(t){
 const directory=realpathSync(mkdtempSync(join(tmpdir(),'fleet-execution-auth-'))),root=join(directory,'work');mkdirSync(root);
 const daemon=new DaemonStore(join(directory,'daemon.sqlite'));
 daemon.workspaces.register({workspaceId:'work',repository:root,commonDirectory:root,identity:'git-fixture',enabled:true});
 daemon.agents.register({registrationId:'agent',agentKind:'codex',nativeCommand:{file:process.execPath,args:['never-started']},workspaceIds:['work']},{status:'entry_checked',compatibility:'unverified',version:'fixture',adapterVersion:'fixture',resolvedFile:process.execPath,fingerprint:'fixture',diagnostic:null,checkedAt:new Date().toISOString()});
 let credential={origin:'https://fleet.example.com',secret:'private-secret',device:{id:'device',ownerSubject:'owner',teamId:'team',generation:1,expiresAt:new Date(Date.now()+60000).toISOString()}},publication=new ExecutionPublication(directory,daemon,{credential:()=>credential});
 t.after(()=>{publication.close();daemon.close();rmSync(directory,{recursive:true,force:true});});
 return {directory,root,daemon,get publication(){return publication;},get credential(){return credential;},set credential(v){credential=v;},authorize:(expectedRevision=0)=>publication.authorize({registrationId:'agent',agentRevision:1,expectedRevision,workspaceIds:['work']}),restart(){publication.close();publication=new ExecutionPublication(directory,daemon,{credential:()=>credential});}};
}
test('execution grants are opt-in, bound to owner and survive credential rotation but never forget/rebind',t=>{
 const f=fixture(t);assert.deepEqual(f.publication.list(),[]);const original=f.credential;f.credential=null;assert.throws(()=>f.authorize(),/platform_pairing_required/);
 f.credential=original;const grant=f.authorize();assert.equal(grant.scope,'local_execution_authorization');assert.doesNotMatch(JSON.stringify(grant),/private-secret|never-started|nativeCommand|roots/);
 f.restart();assert.equal(f.publication.list()[0].enabled,true);
 f.credential={...original,device:{...original.device,generation:2}};assert.equal(f.publication.require('agent',1,grant.target,'work').enabled,true);
 for(const changes of [{ownerSubject:'other'},{deviceId:'other'},{teamId:'other'},{origin:'https://other.example.com'}])assert.throws(()=>f.publication.require('agent',1,{...grant.target,...changes},'work'),/execution_authorization_changed/);
 assert.throws(()=>f.publication.require('agent',1,grant.target,'outside'),/execution_workspace_denied/);
 f.credential={...original,device:{...original.device,expiresAt:new Date(0).toISOString()}};assert.throws(()=>f.publication.require('agent',1,grant.target,'work'),/execution_authorization_changed/);assert.equal(f.publication.list()[0].enabled,true);
 f.credential=null;assert.equal(f.publication.list()[0].enabled,false);f.credential=original;assert.equal(f.publication.list()[0].enabled,false);
 const again=f.authorize(2);assert.equal(again.revision,3);f.credential={...original,device:{...original.device,ownerSubject:'other'}};assert.equal(f.publication.list()[0].enabled,false);
 f.credential=original;assert.equal(f.publication.list()[0].enabled,false);
});
for(const change of ['agent-disable','agent-revision','runtime-reads','workspace-disable','root-replacement'])test(`${change} revokes new execution authority durably`,t=>{
 const f=fixture(t),grant=f.authorize();
 if(change==='agent-disable')f.daemon.agents.disable('agent');
 if(change==='agent-revision'){const agent=f.daemon.agents.get('agent');f.daemon.agents.recordProbe('agent',1,{...agent.probe,version:'updated'});}
 if(change==='runtime-reads')f.daemon.agents.configureRuntimeReads('agent',1,[f.root]);
 if(change==='workspace-disable')f.daemon.workspaces.disable('work');
 if(change==='root-replacement'){renameSync(f.root,f.root+'-old');mkdirSync(f.root);}
 assert.throws(()=>f.publication.require('agent',1,grant.target,'work'),/execution_authorization_changed/);
 const revoked=f.publication.list()[0];assert.equal(revoked.enabled,false);assert.equal(revoked.diagnostic,'execution_authorization_changed');assert.equal(revoked.revision,2);
 if(change==='root-replacement'){rmSync(f.root,{recursive:true});renameSync(f.root+'-old',f.root);}
 f.restart();assert.equal(f.publication.list()[0].enabled,false);
});
test('authorization checks every requested workspace and the exact current Agent revision',t=>{
 const f=fixture(t),input={registrationId:'agent',agentRevision:1,expectedRevision:0,workspaceIds:['work','other']};
 assert.throws(()=>f.publication.authorize(input),/execution_workspace_denied/);assert.deepEqual(f.publication.list(),[]);
 assert.throws(()=>f.publication.authorize({...input,agentRevision:2,workspaceIds:['work']}),/execution_authorization_changed/);
 const first=f.authorize();f.publication.revoke('agent',first.revision);assert.equal(f.publication.list()[0].enabled,false);assert.throws(()=>f.publication.require('agent',1,first.target,'work'),/execution_authorization_changed/);
});

test('read-only catalog filters changed authority without writing revocations; background reconciliation still persists them',t=>{
 const f=fixture(t),grant=f.authorize();assert.equal(f.publication.snapshot(grant.target).length,1);
 f.daemon.agents.disable('agent');const before=structuredClone(f.publication.store.all());
 assert.deepEqual(f.publication.snapshot(grant.target),[]);assert.deepEqual(f.publication.store.all(),before);assert.equal(f.publication.store.get('agent').enabled,true);
 assert.deepEqual(f.publication.catalog(grant.target),[]);assert.equal(f.publication.store.get('agent').enabled,false);assert.equal(f.publication.store.get('agent').revision,2);
});

test('withdrawal of an unused registration survives restart and remains scoped to its original platform',t=>{
 const f=fixture(t);assert.equal(f.publication.wasPublishedHere('agent'),false);
 const grant=f.authorize();assert.equal(f.publication.wasPublishedHere('agent'),true);assert.equal(f.publication.hasWithdrawals(grant.target),false);
 f.daemon.agents.unregister('agent',()=>{throw Error('no task should exist');});
 assert.deepEqual(f.publication.catalog(grant.target),[]);assert.equal(f.publication.store.hasTasks(grant.target),false);
 assert.equal(f.publication.hasWithdrawals(grant.target),true);f.restart();assert.equal(f.publication.hasWithdrawals(grant.target),true);
 assert.throws(()=>f.authorize(2),/execution_authorization_changed/);
 f.credential={...f.credential,device:{...f.credential.device,id:'other-device'}};
 assert.equal(f.publication.wasPublishedHere('agent'),false);assert.equal(f.publication.hasWithdrawals({...grant.target,deviceId:'other-device'}),false);
});

test('explicit re-enable keeps revoked execution authorization and requires a fresh revision-bound grant',t=>{
 const f=fixture(t),grant=f.authorize();const disabled=f.daemon.agents.disable('agent');f.publication.reconcile();
 const enabled=f.daemon.agents.enable('agent',disabled.revision,disabled.probe);
 assert.equal(enabled.enabled,true);assert.deepEqual(f.publication.catalog(grant.target),[]);
 assert.equal(f.publication.list()[0].enabled,false);assert.throws(()=>f.publication.require('agent',grant.revision,grant.target,'work'),/execution_authorization_changed/);
 const fresh=f.publication.authorize({registrationId:'agent',agentRevision:enabled.revision,expectedRevision:2,workspaceIds:['work']});
 assert.equal(fresh.enabled,true);assert.equal(f.publication.catalog(grant.target)[0].agentRevision,enabled.revision);
});

test('recovery target precondition rejects a re-paired account at the authorization boundary',t=>{
 const f=fixture(t),first=f.authorize();f.publication.revoke('agent',first.revision);
 f.credential={...f.credential,device:{...f.credential.device,teamId:'different-team'}};
 assert.throws(()=>f.publication.authorize({registrationId:'agent',agentRevision:1,expectedRevision:2,workspaceIds:['work'],expectedTarget:first.target}),/execution_authorization_changed/);
 assert.equal(f.publication.store.get('agent').enabled,false);
 assert.deepEqual(f.publication.store.get('agent').target,first.target);
});

test('personal terminal recovery cannot silently adopt a replacement workspace',{skip:process.platform==='win32'},t=>{
 const f=fixture(t),{origin,device}=f.credential;
 const expectedTarget={origin,deviceId:device.id,ownerSubject:device.ownerSubject,teamId:device.teamId};
 const authorize=expectedRevision=>f.publication.authorizeTerminal({
   agentRevision:1,registrationId:'agent',expectedRevision,expectedTarget,workspaceIds:['work'],
 });
 authorize(0);
 renameSync(f.root,f.root+'-old');mkdirSync(f.root);
 assert.throws(()=>authorize(2),/execution_root_changed/);
 assert.equal(f.publication.listPersonal()[0].enabled,false);
});

test('owner terminal follows a runnable command across task probe revisions and retains its grant; disabling ends that grant',
  {skip:process.platform==='win32'},t=>{
    const f=fixture(t),agent=f.daemon.agents.get('agent'),{origin,device}=f.credential;
    const target={origin,deviceId:device.id,ownerSubject:device.ownerSubject,teamId:device.teamId};
    const authorize=(agentRevision,expectedRevision)=>f.publication.authorizeTerminal({registrationId:'agent',
      agentRevision,expectedRevision,expectedTarget:target,workspaceIds:['work']});
    const changed={...agent.probe,status:'unavailable',version:null,diagnostic:'agent_entry_contract_missing'};
    f.daemon.agents.recordProbe('agent',1,changed);
    assert.throws(()=>f.publication.authorize({registrationId:'agent',agentRevision:2,expectedRevision:0,workspaceIds:['work']}),/execution_authorization_changed/);
    const grant=authorize(2,0);
    f.daemon.agents.recordProbe('agent',2,{...agent.probe,version:'upgraded'});
    f.restart();
    assert.deepEqual(f.publication.listPersonal(),[grant]);
    assert.deepEqual(authorize(3,1),grant);
    assert.equal(f.publication.requireTerminal('agent',1,target,'work',true).enabled,true);
    assert.deepEqual(f.publication.catalog(target),[]);
    // A restart between disable and reconciliation must still honor that explicit withdrawal.
    const disabled=f.daemon.agents.disable('agent');
    f.daemon.agents.enable('agent',disabled.revision,agent.probe);
    f.restart();
    assert.throws(()=>f.publication.requireTerminal('agent',1,target,'work',true),/terminal_denied/);
    assert.equal(f.publication.listPersonal()[0].enabled,false);
  });

test('personal terminal grant is durable, never published or admitted for tasks, and bound to the owner',
  {skip:process.platform==='win32'},t=>{
 const f=fixture(t);
 const {origin,device}=f.credential;
 const target={origin,deviceId:device.id,ownerSubject:device.ownerSubject,teamId:device.teamId};
 const auth=(expectedRevision=0)=>f.publication.authorizeTerminal({
   agentRevision:1,registrationId:'agent',expectedRevision,expectedTarget:target,workspaceIds:['work'],
 });
 const own=auth();
 assert.equal(own.scope,'personal_terminal');
 assert.doesNotMatch(JSON.stringify(own),/roots|private-secret|never-started/);
 assert.deepEqual(auth(1),own);
 f.restart();
 assert.deepEqual(f.publication.listPersonal(),[own]);
 assert.deepEqual(f.publication.list(),[]);
 assert.deepEqual(f.publication.catalog(target),[]);
 assert.deepEqual(f.publication.snapshot(target),[]);
 assert.throws(()=>f.publication.require('agent',1,target,'work'),/execution_authorization_changed/);
 const access=(personal=true,workspace='work',bound=target)=>f.publication.requireTerminal('agent',1,bound,workspace,personal);
 assert.equal(access().enabled,true);
 assert.throws(()=>access(false),/terminal_denied/);
 assert.throws(()=>access(true,'outside'),/terminal_denied/);
 assert.throws(()=>access(true,'work',{...target,ownerSubject:'other'}),/execution_scope_mismatch/);
 assert.throws(()=>f.authorize(),/terminal_scope_conflict/);
 f.publication.revokeTerminal('agent',1);
 assert.throws(()=>access(),/terminal_denied/);
 assert.deepEqual(f.publication.terminalGrants(target),[]);
 const combined=f.publication.authorize({registrationId:'agent',agentRevision:1,expectedRevision:0,workspaceIds:['work'],interactiveTerminal:true});
 assert.equal(combined.revision,1);
 assert.equal(access(false).enabled,true);
 assert.throws(()=>access(),/terminal_denied/);
 assert.throws(()=>auth(2),/terminal_scope_conflict/);
 f.publication.revoke('agent',1);
 assert.equal(auth(2).revision,3);
 f.daemon.agents.disable('agent');
 assert.deepEqual(f.publication.terminalGrants(target),[]);
 f.restart();
 assert.equal(f.publication.listPersonal()[0].enabled,false);
});
