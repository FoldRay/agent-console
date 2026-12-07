import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { ControlInbox, ControlRejection } from '../src/index.ts';

const request={teamId:'team-a',actorId:'member-a',requestId:'control-1',operation:'run.cancel',payload:{runId:'run-1',context:{a:1,b:2}}};
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'fleet-worker-inbox-')),path=join(root,'platform.sqlite');
  let clock=10000;
  const open=()=>{const db=new DatabaseSync(path);db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');return db;};
  const db=open(),other=open(),inbox=new ControlInbox(db,()=>clock),peer=new ControlInbox(other,()=>clock);
  db.exec('CREATE TABLE domain_effects(id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  t.after(()=>{db.close();other.close();rmSync(root,{recursive:true,force:true});});
  return {root,path,db,other,inbox,peer,setClock:n=>clock=n};
}

test('two connections persist scoped idempotency and detect conflicting requests',t=>{
 const {inbox,peer}=fixture(t);
 const one=inbox.enqueue(request);
 assert.deepEqual(peer.enqueue({...request,payload:{context:{b:2,a:1},runId:'run-1'}}),one);
 assert.equal(one.state,'pending');assert.equal(Object.hasOwn(one,'payload'),false);
 assert.throws(()=>peer.enqueue({...request,operation:'run.recover'}),/control_request_conflict/);
 assert.throws(()=>peer.enqueue({...request,payload:{runId:'run-2'}}),/control_request_conflict/);
 assert.notEqual(peer.enqueue({...request,actorId:'member-b'}).id,one.id);
 assert.notEqual(peer.enqueue({...request,teamId:'team-b'}).id,one.id);
 assert.throws(()=>peer.get('team-b','member-a',one.id),/control_not_found/);
 assert.throws(()=>peer.get('team-a','member-b',one.id),/control_not_found/);
});

test('strict JSON, scope, size and operation validation does not accept lossy retries',t=>{
 const {inbox}=fixture(t);const cycle={};cycle.self=cycle;
 for(const payload of [undefined,NaN,Infinity,{lost:undefined},[undefined],new Date(),cycle])
   assert.throws(()=>inbox.enqueue({...request,payload}),/invalid_control_json/);
 assert.throws(()=>inbox.enqueue({...request,payload:'x'.repeat(2*1024*1024)}),/control_payload_too_large/);
 assert.throws(()=>inbox.enqueue({...request,teamId:'../team'}),/invalid_control_scope/);
 assert.throws(()=>inbox.enqueue({...request,actorId:'user\nsecret'}),/invalid_control_scope/);
 assert.throws(()=>inbox.enqueue({...request,operation:'shell.exec'}),/invalid_control_request/);
});

test('exclusive lease, expiry, renewal and release preserve monotonic fencing',t=>{
 const {inbox,peer,setClock}=fixture(t),a=inbox.acquire('worker-a',1000);
 assert.deepEqual(inbox.acquire('worker-a',1000),a);
 assert.throws(()=>peer.acquire('worker-b',1000),/worker_lease_busy/);
 setClock(10500);const renewed=inbox.renew(a,1000);assert.equal(renewed.epoch,a.epoch);
 setClock(11000);assert.throws(()=>peer.acquire('worker-b',1000),/worker_lease_busy/);
 setClock(11500);assert.throws(()=>inbox.renew(renewed,1000),/worker_lease_lost/);
 const b=peer.acquire('worker-b',1000);assert.equal(b.epoch,a.epoch+1);
 assert.throws(()=>inbox.write(a,()=>assert.fail('stale callback must not execute')),/worker_lease_lost/);
 assert.throws(()=>inbox.release(a),/worker_lease_lost/);
 peer.release(b);const c=inbox.acquire('worker-a',1000);assert.equal(c.epoch,b.epoch+1);
});

test('domain change and final receipt commit once, preserving original actor and request',t=>{
 const {inbox,peer,db}=fixture(t),accepted=inbox.enqueue(request),lease=inbox.acquire('worker-a',1000);
 const applied=inbox.applyNext(lease,input=>{assert.deepEqual(input,request);db.prepare('INSERT INTO domain_effects VALUES(?,?)').run(input.requestId,'cancelled');return {accepted:true};});
 assert.equal(applied.state,'applied');assert.deepEqual(applied.result,{accepted:true});
 assert.deepEqual(peer.get('team-a','member-a',accepted.id),applied);
 assert.deepEqual(peer.enqueue(request),applied);
 assert.equal(inbox.applyNext(lease,()=>assert.fail('receipt must prevent replay')),null);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM domain_effects').get().n,1);
});

test('unexpected error, invalid result and lease expiry roll back domain and acknowledgement',t=>{
 const {inbox,peer,db,setClock}=fixture(t),accepted=inbox.enqueue(request),lease=inbox.acquire('worker-a',1000);
 for(const failure of ['throw','invalid','expired']){
   assert.throws(()=>inbox.applyNext(lease,()=>{
     db.prepare('INSERT INTO domain_effects VALUES(?,?)').run('one',failure);
     if(failure==='throw')throw Error('storage_temporarily_unavailable');
     if(failure==='invalid')return undefined;
     setClock(11000);return {accepted:true};
   }),/storage_temporarily_unavailable|invalid_control_json|worker_lease_lost/);
   assert.equal(db.prepare('SELECT COUNT(*) AS n FROM domain_effects').get().n,0);
   assert.equal(peer.get('team-a','member-a',accepted.id).state,'pending');
 }
 const next=peer.acquire('worker-b',1000);
 assert.equal(peer.applyNext(next,()=>({accepted:true})).state,'applied');
});

test('domain refusal rolls back its partial writes while preserving only a stable error receipt',t=>{
 const {inbox,peer,db}=fixture(t),accepted=inbox.enqueue(request),lease=inbox.acquire('worker-a',1000);
 const refused=inbox.applyNext(lease,()=>{db.prepare('INSERT INTO domain_effects VALUES(?,?)').run('one','never');throw new ControlRejection('approval_expired');});
 assert.equal(refused.state,'rejected');assert.equal(refused.error,'approval_expired');assert.equal(refused.result,null);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM domain_effects').get().n,0);
 assert.deepEqual(peer.get('team-a','member-a',accepted.id),refused);
 assert.equal(inbox.applyNext(lease,()=>assert.fail('must not retry refusal')),null);
});

test('killing a real worker before COMMIT leaves pending control and no partial domain write', {timeout:15000,skip:process.platform==='win32'},async t=>{
 const {path,inbox,peer,db,setClock}=fixture(t),accepted=inbox.enqueue(request);
 const child=fork(new URL('./fixtures/crash-before-commit.mjs',import.meta.url),[path],{stdio:['ignore','ignore','pipe','ipc']});
 t.after(()=>{if(child.exitCode===null&&!child.killed)child.kill('SIGKILL');});
 const [message]=await once(child,'message');assert.equal(message,'domain-written');
 const closed=once(child,'exit');child.kill('SIGKILL');await closed;
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM domain_effects').get().n,0);
 assert.equal(peer.get('team-a','member-a',accepted.id).state,'pending');
 setClock(12000);const lease=peer.acquire('replacement-worker',1000);assert.equal(lease.epoch,2);
 const applied=peer.applyNext(lease,input=>{peer.db.prepare('INSERT INTO domain_effects VALUES(?,?)').run(input.requestId,'after-recovery');return {accepted:true};});
 assert.equal(applied.state,'applied');assert.equal(db.prepare('SELECT COUNT(*) AS n FROM domain_effects').get().n,1);
});


test('async handlers never enter the transaction and nested transactions are rejected',t=>{
 const {inbox,db}=fixture(t),accepted=inbox.enqueue(request),lease=inbox.acquire('worker-a',1000);
 let entered=false;
 assert.throws(()=>inbox.applyNext(lease,async()=>{entered=true;return null;}),/async_worker_transaction/);
 assert.throws(()=>inbox.write(lease,async()=>{entered=true;}),/async_worker_transaction/);
 assert.equal(entered,false);
 assert.throws(()=>inbox.write(lease,()=>inbox.enqueue({...request,requestId:'nested'})),/control_transaction_already_open/);
 assert.equal(db.isTransaction,false);
 assert.equal(inbox.get('team-a','member-a',accepted.id).state,'pending');
});

test('committed idempotent receipts remain readable while another connection holds the write lock',t=>{
 const {db,other,inbox}=fixture(t),receipt=inbox.enqueue(request);
 db.exec('PRAGMA busy_timeout=0');other.exec('BEGIN IMMEDIATE');
 try{
  other.prepare("UPDATE orchestration_controls SET state='applied',result=? WHERE id=?").run(JSON.stringify({ok:true}),receipt.id);
  assert.deepEqual(inbox.enqueue(request),receipt); // Only committed state is visible.
  assert.throws(()=>inbox.enqueue({...request,payload:{runId:'foreign'}}),/control_request_conflict/);
  assert.throws(()=>inbox.enqueue({...request,requestId:'new'}),e=>e.errcode===5);
 }finally{other.exec('ROLLBACK');}
 assert.equal(Number(db.prepare('SELECT count(*) n FROM orchestration_controls').get().n),1);
 db.exec('BEGIN');try{assert.throws(()=>inbox.enqueue(request),/control_transaction_already_open/);}finally{db.exec('ROLLBACK');}
});
