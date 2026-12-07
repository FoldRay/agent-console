import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fork, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { ControlInbox, ControlRejection } from '@agent-console/orchestration';
import { DemoStore } from '@agent-console/orchestration/runtime/demo-store';
import { DemoEngine } from '@agent-console/orchestration/runtime/demo-engine';
import { startWorker } from '../src/index.ts';

const workflow={name:'Worker restart',nodes:[{name:'Writer',description:'',prompt:'Write',agentId:'demo-codex'}]};
const request=(id,operation,payload)=>({teamId:'local',actorId:'user-a',requestId:id,operation,payload});
test('worker started through the current release link rejects a missing configuration',t=>{
 const root=mkdtempSync(join(tmpdir(),'fleet-worker-release-')),current=join(root,'current');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 symlinkSync(fileURLToPath(new URL('../../../',import.meta.url)),current,'junction');
 const result=spawnSync(process.execPath,[join(current,'apps/worker/src/process.ts')],{encoding:'utf8',timeout:15000});
 assert.equal(result.status,1);
 assert.match(result.stderr,/"code":"worker_config_required"/);
});

async function until(read,check,timeout=5000){const end=Date.now()+timeout;while(Date.now()<end){const value=read();if(check(value))return value;await delay(15);}throw Error('condition_timeout');}
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'fleet-worker-process-')),path=join(root,'platform.sqlite');
 const initial=new DemoStore(path);initial.close();
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=3000');const api=new ControlInbox(db),children=[];
 t.after(async()=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null)continue;const closed=once(child,'exit');child.kill('SIGKILL');await closed;}db.close();rmSync(root,{recursive:true,force:true});});
 const launch=async owner=>{
  const child=fork(new URL('./fixtures/worker-process.mjs',import.meta.url),[path,owner],{stdio:['ignore','ignore','pipe','ipc']});children.push(child);let stderr='';child.stderr.on('data',data=>stderr+=data.toString());
  const messages=[];child.on('message',value=>messages.push(value));
  await until(()=>messages.find(m=>m.type==='worker.ready'),Boolean).catch(error=>{throw Error(error.message+stderr);});
  return {child,messages,ready:messages[0]};
 };
 const readRun=id=>{const row=db.prepare('SELECT record FROM demo_runs WHERE id=?').get(id);return row?JSON.parse(row.record):null;};
 return {path,db,api,launch,readRun};
}

test('real process restart drains cancellation submitted while the worker is down without recreating the run', {timeout:15000,skip:process.platform==='win32'},async t=>{
 const {db,api,launch,readRun}=fixture(t);
 const submitted=api.enqueue(request('create','run.create',workflow)),first=await launch('first');
 const created=await until(()=>api.get('local','user-a',submitted.id),r=>r.state==='applied');
 assert.equal(readRun(created.result.id).state,'queued');
 const died=once(first.child,'exit');first.child.kill('SIGKILL');await died;
 const cancelled=api.enqueue(request('cancel','run.cancel',{runId:created.result.id}));
 assert.equal(cancelled.state,'pending');assert.equal(readRun(created.result.id).cancelRequested,false);
 await until(()=>db.prepare('SELECT expires_at FROM orchestration_worker_lease').get().expires_at,expires=>expires<=Date.now());
 const second=await launch('replacement');assert.equal(second.ready.epoch,first.ready.epoch+1);
 await until(()=>api.get('local','user-a',cancelled.id),r=>r.state==='applied');
 const done=await until(()=>readRun(created.result.id),r=>r.state==='cancelled');
 assert.equal(done.audit.filter(e=>e.action==='run.cancel_requested').length,1);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM demo_runs').get().n,1);
 assert.equal(api.enqueue(request('create','run.create',workflow)).result.id,done.id);
 const exit=once(second.child,'exit');second.child.send('stop');await exit;
 assert.equal(db.prepare('SELECT expires_at FROM orchestration_worker_lease').get().expires_at,0);
});

test('SIGSTOP takeover fences the resumed old process without double applying control', {timeout:15000,skip:process.platform==='win32'},async t=>{
 const {db,api,launch}=fixture(t),first=await launch('paused-worker');
 first.child.send('pause');
 await until(()=>first.messages.find(m=>m.type==='worker.pausing'&&!m.writeLock),Boolean);
 await until(()=>db.prepare('SELECT expires_at FROM orchestration_worker_lease').get().expires_at,expires=>expires<=Date.now());
 const second=await launch('replacement');
 const submitted=api.enqueue(request('create','run.create',workflow));
 await until(()=>api.get('local','user-a',submitted.id),r=>r.state==='applied');
 first.child.kill('SIGCONT');
 await until(()=>first.messages.find(m=>m.type==='worker.error'&&m.code==='worker_lease_lost'),Boolean);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM demo_runs').get().n,1);
 assert.equal(db.prepare('SELECT owner FROM orchestration_worker_lease').get().owner,'replacement');
 const oldExit=once(first.child,'exit');first.child.send('stop');await oldExit;
 assert.ok(db.prepare('SELECT expires_at FROM orchestration_worker_lease').get().expires_at>Date.now());
 const exit=once(second.child,'exit');second.child.send('stop');await exit;
});

test('one worker serializes controls with engine turns and rechecks authorization at application time', {timeout:5000},async t=>{
 const {path,api}=fixture(t),store=new DemoStore(path);let releaseTurn,busy=false,handled=0;
 const engine=new DemoEngine(store,{online:()=>false,call:async()=>{}});
 engine.tick=async()=>{busy=true;await new Promise(resolve=>releaseTurn=resolve);busy=false;};
 const errors=[];
 const worker=startWorker({teamId:'local',store,tickMs:10,createEngine:()=>engine,authorize:()=>{throw new ControlRejection('permission_denied');},handle:()=>{assert.equal(busy,false);handled++;return {};},onError:code=>errors.push(code)});
 t.after(async()=>{releaseTurn?.();await worker.close();store.close();});
 await until(()=>busy,Boolean);
 const pending=api.enqueue(request('revoked','run.cancel',{}));assert.equal(api.get('local','user-a',pending.id).state,'pending');
 engine.tick=async()=>{};releaseTurn();
 const rejected=await until(()=>api.get('local','user-a',pending.id),r=>r.state==='rejected');
 assert.equal(rejected.error,'permission_denied');assert.equal(handled,0);assert.deepEqual(errors,[]);
});

test('a paused SQLite writer prevents takeover until its uncommitted transaction is released',{timeout:15000,skip:process.platform==='win32'},async t=>{
 const {db,path,launch}=fixture(t),first=await launch('locked-worker');
 first.child.send('pause-with-lock');await until(()=>first.messages.find(m=>m.type==='worker.pausing'&&m.writeLock),Boolean);
 await until(()=>db.prepare('SELECT expires_at FROM orchestration_worker_lease').get().expires_at,expires=>expires<=Date.now());
 // A lease cannot bypass the OS/database lock. Use the already initialized schema.
 const peer=new DatabaseSync(path,{timeout:0});const api=new ControlInbox(peer);
 try{
  assert.throws(()=>api.acquire('replacement',1000),e=>e.errcode===5);
  assert.equal(db.prepare('SELECT owner FROM orchestration_worker_lease').get().owner,'locked-worker');
  first.child.kill('SIGCONT');
  await until(()=>first.messages.find(m=>m.type==='worker.error'&&m.code==='worker_lease_lost'),Boolean);
  const next=api.acquire('replacement',1000);assert.equal(next.epoch,first.ready.epoch+1);api.release(next);
 }finally{first.child.kill('SIGCONT');peer.close();}
});


test('worker resumes committed artifact cleanup while new retention is disabled',{timeout:5000},async t=>{
 const {path}=fixture(t),store=new DemoStore(path),id='e'.repeat(64),now=Date.now(),outputs=[{path:'result.md',required:true}];
 const manifest={version:1,collectionId:id,taskId:'task',attemptId:'attempt',createdAt:new Date(now-86400000).toISOString(),outputs,files:[],issues:[{path:'result.md',required:true,code:'missing'}]};
 store.artifacts.register({runId:'run',taskId:'task',attemptId:'attempt',deviceId:null},manifest,outputs,now-86400000);
 store.db.exec('BEGIN IMMEDIATE');store.artifacts.expire(id,now,1,now);store.db.exec('COMMIT');
 const engine=new DemoEngine(store,{online:()=>false,call:async()=>{assert.fail('maintenance must not call Agent');}});engine.tick=async()=>{};
 const errors=[],worker=startWorker({teamId:'local',store,tickMs:10,createEngine:()=>engine,authorize:()=>{},handle:()=>({}),onError:code=>errors.push(code)});
 t.after(async()=>{await worker.close();store.close();});
 await until(()=>store.artifacts.expiration(id),state=>state.cleanupState==='deleted');assert.deepEqual(errors,[]);
});

test('configured worker accepts only an explicit valid retention policy',async()=>{
 const {validateWorkerConfig}=await import('../src/process.ts');
 const config={teamId:'local',directory:join(tmpdir(),'data'),gatewayUrl:'http://127.0.0.1:4000/worker',gatewayCredentialFile:join(tmpdir(),'key')};
 assert.equal(validateWorkerConfig(config).nodeArtifactRetention,undefined);
 assert.deepEqual(validateWorkerConfig({...config,nodeArtifactRetention:{days:7}}).nodeArtifactRetention,{days:7});
 assert.throws(()=>validateWorkerConfig({...config,nodeArtifactRetention:{days:0}}),/invalid_node_artifact_retention/);
 assert.equal(validateWorkerConfig(config).artifactRetention,undefined);
 assert.deepEqual(validateWorkerConfig({...config,artifactRetention:{days:30}}).artifactRetention,{days:30});
 assert.throws(()=>validateWorkerConfig({...config,artifactRetention:{days:0}}),/invalid_artifact_retention/);
 assert.deepEqual(validateWorkerConfig({...config,eventRetention:{days:30}}).eventRetention,{days:30});
 assert.throws(()=>validateWorkerConfig({...config,eventRetention:{days:-1}}),/invalid_event_retention/);
});

test('configured event retention runs inside the owning worker without executing an Agent',{timeout:5000},async t=>{
 const {path}=fixture(t),store=new DemoStore(path),run=store.create('expiry',workflow),task=run.tasks[0],scope={attemptId:'expiry-attempt',hostInstanceId:'expiry-host',sessionBindingId:'expiry-binding'};
 task.command={command:{commandId:'expiry',scope}};task.state='running';store.save(run);
 const events=[{seq:1,type:'host.started',...scope},{seq:2,type:'agent.message',text:'expired worker message'},{seq:3,type:'native.exited',code:0}],seal={protocolVersion:1,scope,sealId:'expiry-seal',finalSeq:3,exitSeq:3,sealedAt:new Date().toISOString(),coverage:'mapped_events_only'};
 store.ingest(run,task,{taskId:task.id,scope,events,nextSeq:3,lastSeq:3,seal});task.state='succeeded';run.state='succeeded';store.save(run);run.updatedAt=new Date(Date.now()-3*86400000).toISOString();store.db.prepare('UPDATE demo_runs SET record=? WHERE id=?').run(JSON.stringify(run),run.id);
 const engine=new DemoEngine(store,{online:()=>false,call:async()=>assert.fail('maintenance cannot execute agents')});engine.tick=async()=>{};const errors=[];
 const worker=startWorker({teamId:'local',store,eventRetention:{days:1},tickMs:10,createEngine:()=>engine,authorize:()=>{},handle:()=>({}),onError:code=>errors.push(code)});
 t.after(async()=>{await worker.close();store.close();});
 await until(()=>store.eventHistory.summary(task.id,scope.attemptId),summary=>summary.expiredCount===1);assert.deepEqual(errors,[]);assert.equal(store.get(run.id).state,'succeeded');assert.equal(store.get(run.id).tasks[0].cursor,3);
});

test('node retention dispatches through the owning worker and confirms only the exact receipt',{timeout:5000},async t=>{
 const {path}=fixture(t),store=new DemoStore(path),run=store.create('cleanup',workflow),task=run.tasks[0],now=Date.now(),scope={attemptId:'cleanup-attempt',hostInstanceId:'cleanup-host',sessionBindingId:'cleanup-binding'};
 task.command={command:{commandId:'cleanup',scope}};task.state='running';store.save(run);
 store.ingest(run,task,{taskId:task.id,scope,events:[{seq:1,type:'host.started',...scope},{seq:2,type:'native.exited',code:0}],nextSeq:2,lastSeq:2,seal:{protocolVersion:1,scope,sealId:'cleanup-seal',finalSeq:2,exitSeq:2,sealedAt:new Date().toISOString(),coverage:'mapped_events_only'}});
 const id='a'.repeat(64),outputs=[{path:'result.md',required:true}],manifest={version:1,collectionId:id,taskId:task.id,attemptId:scope.attemptId,createdAt:new Date(now-3*86400000).toISOString(),outputs,files:[],issues:[{path:'result.md',required:true,code:'missing'}]};
 store.artifacts.register({runId:run.id,taskId:task.id,attemptId:scope.attemptId,deviceId:'device'},manifest,outputs,now-3*86400000);task.executionTarget={deviceId:'device'};task.artifactCollectionId=id;task.state='failed';run.state='failed';store.save(run);run.updatedAt=new Date(now-2*86400000).toISOString();store.db.prepare('UPDATE demo_runs SET record=? WHERE id=?').run(JSON.stringify(run),run.id);
 const calls=[],engine=new DemoEngine(store,{online:()=>false,call:async()=>assert.fail('legacy transport forbidden')},{context:(s,r,t)=>{assert.equal(s,store);assert.equal(r.id,run.id);assert.equal(t.id,task.id);return {rpc:{call:async call=>{calls.push(call);return {collectionId:id,state:'released'};}}};}});engine.tick=async()=>{};const errors=[];
 const worker=startWorker({teamId:'local',store,nodeArtifactRetention:{days:1},tickMs:10,createEngine:()=>engine,authorize:()=>{},handle:()=>({}),onError:code=>errors.push(code)});t.after(async()=>{await worker.close();store.close();});
 await until(()=>store.artifacts.view(id).nodeCleanup,state=>state?.state==='released');assert.deepEqual(errors,[]);assert.equal(calls.length,1);assert.deepEqual(calls[0],{operation:'artifacts.release',payload:{taskId:task.id,attemptId:scope.attemptId,manifest}});
});

test('source-history maintenance uses the owner transport and retains platform history',{timeout:5000},async t=>{
 const {historyFixture}=await import('../../../packages/local-runtime/test/fixtures/history-retention.mjs');
 const {syncExecutionEvidence}=await import('../../../packages/orchestration/src/runtime/execution-evidence-transfer.ts');
 const cleanup=[],node=historyFixture({after:fn=>cleanup.push(fn)}),store=new DemoStore(join(node.root,'platform.sqlite'));
 let worker;t.after(async()=>{await worker?.close();store.close();for(const fn of cleanup)fn();});
 const run=store.create('source-cleanup',workflow),task=run.tasks[0];task.id='task';task.command=node.input;task.executionTarget={deviceId:'device'};task.state='running';store.save(run);
 store.ingest(run,task,{taskId:task.id,scope:node.scope,events:node.events,nextSeq:node.seal.finalSeq,lastSeq:node.seal.finalSeq,seal:node.seal});
 const snapshot=node.store.executionEvidence.snapshot('host');store.executionEvidence.observe(task.id,'attempt',snapshot);
 await syncExecutionEvidence(store,task.id,'attempt',{online:()=>true,call:async c=>c.operation==='task.evidence'?{snapshot,kind:c.payload.kind,page:node.store.executionEvidence.page('host',c.payload.kind,c.payload.afterSeq,c.payload.limit)}:node.store.executionEvidence.acknowledge('host',c.payload.receipt)});
 store.sourceGapReports.observe(task.id,'attempt',0);store.sourceGapReports.finish(task.id,'attempt',null,0);task.state='succeeded';run.state='succeeded';store.save(run);run.updatedAt=new Date(Date.now()-2*86400000).toISOString();store.db.prepare('UPDATE demo_runs SET record=? WHERE id=?').run(JSON.stringify(run),run.id);
 const calls=[],errors=[],engine=new DemoEngine(store,{online:()=>false,call:async()=>assert.fail('wrong transport')},{context:(s,r,t)=>({rpc:{call:async call=>{assert.equal(t.id,'task');calls.push(call);node.store.releaseHistory('task','attempt',call.payload.receipt,node.root,node.now);node.store.history.tick(node.root,node.now);return node.store.history.summary('host');}}})});engine.tick=async()=>{};
 worker=startWorker({teamId:'local',store,nodeHistoryRetention:{days:1},tickMs:10,createEngine:()=>engine,authorize:()=>{},handle:()=>({}),onError:code=>errors.push(code)});
 await until(()=>store.nodeHistory.summary('task','attempt'),state=>state?.state==='released');assert.deepEqual(errors,[]);assert.equal(calls.length,1);assert.equal(calls[0].operation,'task.history.release');assert.deepEqual(calls[0].payload.receipt,node.receipt);assert.equal(store.events('task').length,node.events.length);assert.equal(node.store.executionStopped('host'),true);
});
