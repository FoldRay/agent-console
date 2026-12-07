import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ControlInbox, ControlRejection } from '../src/index.ts';
import { DemoStore } from '../src/runtime/demo-store.ts';
import { DemoEngine } from '../src/runtime/demo-engine.ts';
import { applyDomainControl } from '../src/runtime/domain-controls.ts';
import { installWorkerWriteFence, fenceEngineRpc, fenceExecutionGateway } from '../src/runtime/worker-fence.ts';
import { beginDomainTransaction } from '../src/runtime/transaction.ts';

const workflow = {name:'Control fixture',nodes:[{name:'Writer',description:'',prompt:'Write',agentId:'demo-codex'}]};
function fixture(t) {
 const root=mkdtempSync(join(tmpdir(),'fleet-domain-controls-')),path=join(root,'platform.sqlite');
 const store=new DemoStore(path),api=new DatabaseSync(path);let now=10000;
 const inbox=new ControlInbox(store.db,()=>now),peer=new ControlInbox(api,()=>now),lease=inbox.acquire('worker-a',1000);
 t.after(()=>{api.close();store.close();rmSync(root,{recursive:true,force:true});});
 return {store,api,inbox,peer,lease,setClock:value=>now=value,clock:()=>now};
}
const control=(requestId,operation='run.cancel')=>({teamId:'local',actorId:'user-a',requestId,operation,payload:{}});

test('run creation and its receipt commit atomically through the real domain store',t=>{
 const {store,peer,inbox,lease,api}=fixture(t),accepted=peer.enqueue(control('create','run.create'));
 const done=applyDomainControl(store,inbox,lease,()=>({id:store.create('create',workflow).id}),()=>{});
 assert.equal(done.state,'applied');assert.equal(done.id,accepted.id);
 assert.equal(api.prepare('SELECT id FROM demo_runs').get().id,done.result.id);
 assert.equal(store.get(done.result.id).state,'queued');
 assert.equal(applyDomainControl(store,inbox,lease,()=>assert.fail('no duplicate run'),()=>{}),null);
});

test('failed acknowledgement restores both persisted and in-memory cancellation',t=>{
 const {store,peer,inbox,lease,api}=fixture(t),run=store.create('r',workflow),before=structuredClone(run);
 peer.enqueue(control('cancel'));
 const cancel=()=>{const current=store.get(run.id);current.cancelRequested=true;current.tasks[0].state='cancelled';store.save(current,'cancel');};
 assert.throws(()=>applyDomainControl(store,inbox,lease,()=>{cancel();return undefined;},()=>{}),/invalid_control_json/);
 assert.deepEqual(store.get(run.id),before);
 assert.deepEqual(JSON.parse(api.prepare('SELECT record FROM demo_runs').get().record),before);
 const rejected=applyDomainControl(store,inbox,lease,()=>{cancel();throw new ControlRejection('permission_denied');},()=>{});
 assert.equal(rejected.state,'rejected');assert.deepEqual(store.get(run.id),before);
});

test('failed creation disappears from memory and retry can create exactly one run',t=>{
 const {store,peer,inbox,lease,api}=fixture(t);peer.enqueue(control('create','run.create'));
 assert.throws(()=>applyDomainControl(store,inbox,lease,()=>{store.create('create',workflow);throw Error('io_failure');},()=>{}),/io_failure/);
 assert.equal(store.runs.size,0);assert.equal(api.prepare('SELECT COUNT(*) n FROM demo_runs').get().n,0);
 assert.equal(applyDomainControl(store,inbox,lease,()=>({id:store.create('create',workflow).id}),()=>{}).state,'applied');
 assert.equal(store.runs.size,1);
});

test('catalog revision savepoint cannot commit before its outer control receipt',t=>{
 const {store,peer,inbox,lease,api}=fixture(t),old=store.catalog.latest('roles','writer');
 peer.enqueue(control('edit','catalog.save'));
 const edit=()=>store.catalog.save('roles',{id:'writer',expectedRevision:old.revision,definition:{...old.definition,name:'Changed'}});
 assert.throws(()=>applyDomainControl(store,inbox,lease,()=>{edit();throw Error('io_failure');},()=>{}),/io_failure/);
 assert.equal(store.catalog.latest('roles','writer').revision,old.revision);
 assert.equal(api.prepare("SELECT MAX(revision) n FROM demo_roles WHERE id='writer'").get().n,old.revision);
 const done=applyDomainControl(store,inbox,lease,()=>edit(),()=>{});
 assert.equal(done.result.revision,old.revision+1);
});

test('current authorization is checked before mutation and again by domain writes',t=>{
 const {store,peer,inbox,lease}=fixture(t);peer.enqueue(control('edit','catalog.save'));
 let checks=0;
 const rejected=applyDomainControl(store,inbox,lease,()=>store.catalog.save('roles',{id:'new',expectedRevision:0,definition:{name:'New',description:'',prompt:'Work'}}),()=>{
  if(++checks===2)throw new ControlRejection('permission_denied');
 });
 assert.equal(checks,2);assert.equal(rejected.error,'permission_denied');assert.equal(store.catalog.latest('roles','new'),null);
});

test('nested transaction rollback preserves an outer transaction without leaking partial edits',t=>{
 const {store}=fixture(t),db=store.db;db.exec('CREATE TABLE effects(id TEXT PRIMARY KEY)');
 const outer=beginDomainTransaction(db);db.prepare('INSERT INTO effects VALUES(?)').run('outer');
 const inner=beginDomainTransaction(db);db.prepare('INSERT INTO effects VALUES(?)').run('inner');inner.rollback();
 assert.equal(db.isTransaction,true);assert.deepEqual(db.prepare('SELECT id FROM effects').all().map(x=>x.id),['outer']);
 outer.commit();assert.equal(db.isTransaction,false);assert.throws(()=>outer.commit(),/domain_transaction_closed/);
});

test('a replaced worker cannot write domain tables, while API enqueue remains available',t=>{
 const {store,peer,inbox,lease,setClock,clock,api}=fixture(t),run=store.create('r',workflow);
 const remove=installWorkerWriteFence(inbox,lease,clock);
 store.save(run,'before_takeover');setClock(11000);const replacement=peer.acquire('worker-b',1000);
 for(const sql of ["UPDATE demo_runs SET record='{}'",'DELETE FROM demo_runs',"INSERT INTO demo_scheduler VALUES('stale','bad')", "UPDATE demo_roles SET record='{}'"])
  assert.throws(()=>store.db.exec(sql),/worker_lease_lost/);
 assert.equal(peer.enqueue(control('while-old-paused')).state,'pending');
 assert.equal(JSON.parse(api.prepare('SELECT record FROM demo_runs').get().record).id,run.id);
 peer.write(replacement,()=>api.prepare('INSERT INTO demo_scheduler VALUES(?,?)').run('new','ok'));
 remove();
});

test('expired RPC response is discarded and no next command can leave the old worker',async t=>{
 const {inbox,lease,peer,setClock}=fixture(t);let calls=0,resolve;
 const rpc=fenceEngineRpc(inbox,lease,{online:()=>true,call:()=>{calls++;return new Promise(r=>resolve=r);}});
 const pending=rpc.call({operation:'inventory',payload:{}});
 setClock(11000);peer.acquire('worker-b',1000);resolve({agents:[]});
 await assert.rejects(pending,/worker_lease_lost/);
 await assert.rejects(rpc.call({operation:'inventory',payload:{}}),/worker_lease_lost/);assert.equal(calls,1);
 const gateway=fenceExecutionGateway(inbox,lease,{online:()=>assert.fail(),status:()=>assert.fail(),call:()=>assert.fail()});
 assert.throws(()=>gateway.online('local','device'),/worker_lease_lost/);
 await assert.rejects(gateway.call('local','device',{}),/worker_lease_lost/);
});

test('cancelled queued task is reconciled without dispatching after the domain transaction',async t=>{
 const {store,peer,inbox,lease}=fixture(t),run=store.create('r',workflow);peer.enqueue(control('cancel'));
 applyDomainControl(store,inbox,lease,()=>{const current=store.get(run.id);current.cancelRequested=true;store.save(current,'run.cancel_requested');return {accepted:true};},()=>{});
 const engine=new DemoEngine(store,{online:()=>false,call:()=>assert.fail('cancel must not dispatch')});
 await engine.tick();assert.equal(store.get(run.id).state,'cancelled');
});

test('shared HTTP run commands durably refuse invalid input and do not turn storage failure into user rejection',async t=>{
 const {dispatchRunControl}=await import('../src/runtime/run-commands.ts');
 const {store,peer,inbox,lease}=fixture(t),engine=new DemoEngine(store,{online:()=>false,call:async()=>{}});
 const apply=()=>applyDomainControl(store,inbox,lease,request=>dispatchRunControl(engine,request),()=>{});
 peer.enqueue({...control('bad','run.create'),payload:{requestId:'bad',workflow:{name:'bad',nodes:[]}}});
 assert.equal(apply().error,'invalid_workflow');assert.equal(store.runs.size,0);
 peer.enqueue({...control('create','run.create'),payload:{requestId:'create',workflow}});
 const created=apply();assert.equal(created.state,'applied');assert.equal(created.result.kind,'workflow');
 const queued=peer.enqueue({...control('cancel'),payload:{runId:created.result.id}});
 store.db.exec("CREATE TEMP TRIGGER fail_storage BEFORE UPDATE ON demo_runs BEGIN SELECT RAISE(ABORT,'storage_unavailable'); END");
 assert.throws(apply,/storage_unavailable/);
 assert.equal(peer.get('local','user-a',queued.id).state,'pending');assert.equal(store.get(created.result.id).cancelRequested,false);
 store.db.exec('DROP TRIGGER fail_storage');assert.equal(apply().state,'applied');
 const cancelled=store.get(created.result.id);assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.audit.filter(a=>a.action==='run.cancel_requested').length,1);
});

test('worker approval control preserves conflict and expiration as durable refusals',async t=>{
 const {dispatchRunControl}=await import('../src/runtime/run-commands.ts');
 const {store,peer,inbox,lease}=fixture(t),run=store.create('r',workflow),task=run.tasks[0],engine=new DemoEngine(store,{online:()=>false,call:async()=>{}});
 task.approvals.i={status:'pending',request:{scope:{interactionId:'i'},revision:1,expiresAt:new Date(Date.now()+60000).toISOString()}};store.save(run);
 const decide=(id,decision)=>{
  peer.enqueue({...control(id,'run.decide'),payload:{runId:run.id,body:{taskId:task.id,interactionId:'i',decision}}});
  return applyDomainControl(store,inbox,lease,request=>dispatchRunControl(engine,request),()=>{});
 };
 assert.equal(decide('allow','allow').state,'applied');const responseId=store.get(run.id).tasks[0].decisions.i.responseId;
 assert.equal(decide('conflict','deny').error,'decision_conflict');assert.equal(store.get(run.id).tasks[0].decisions.i.responseId,responseId);
 const current=store.get(run.id).tasks[0];delete current.decisions.i;current.approvals.i.request.expiresAt=new Date(0).toISOString();store.save(store.get(run.id));
 assert.equal(decide('expired','allow').error,'approval_expired');assert.deepEqual(store.get(run.id).tasks[0].decisions,{});
});
