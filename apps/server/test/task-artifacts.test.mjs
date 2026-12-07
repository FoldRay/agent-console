import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DemoStore} from '../src/demo-store.ts';
import {DemoEngine} from '../src/demo-engine.ts';
import {archiveTaskOutputs,archivedFileContext,beginEvidenceClosure} from '../src/task-artifacts.ts';
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'fleet task archive ')),path=join(root,'store.sqlite');let store=new DemoStore(path);
 t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
 const run=store.create('request',{name:'Files',nodes:[{name:'Files',description:'',prompt:'Create files',agentId:'fixture',outputs:[{path:'extra.txt',required:false}]}]});
 const task=run.tasks[0];task.command={command:{scope:{attemptId:'attempt',hostInstanceId:'attempt'+"-host",sessionBindingId:'attempt'+"-binding"}},execution:{outputs:task.node.outputs}};task.state='archiving';
 const texts={'extra.txt':'additional output','result.md':'final summary'};
 const manifest={version:1,collectionId:'f'.repeat(64),taskId:task.id,attemptId:'attempt',createdAt:new Date().toISOString(),outputs:[{path:'extra.txt',required:false},{path:'result.md',required:true}],files:Object.entries(texts).map(([path,text],i)=>({path,required:path==='result.md',candidateId:`file-0${i}`,bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')})),issues:[]};
 const calls=[];let lostReply=true;
 const rpc={call:async call=>{
  calls.push(call.operation);
  if(call.operation==='artifacts.collect')return manifest;
  assert.equal(call.operation,'artifacts.upload');const p=call.payload,file=manifest.files.find(f=>f.candidateId===p.candidateId);
  const result=await store.artifacts.upload(p.collectionId,p.candidateId,p.uploadToken,(async function*(){yield Buffer.from(texts[file.path]);})(),async()=>{});
  if(lostReply){lostReply=false;throw Error('reply_lost');}return result;
 }};
 return {get store(){return store;},run,task,manifest,calls,rpc,reopen(){store.close();store=new DemoStore(path);return store.get(run.id);}};
}
test('lost upload ACK and platform restart continue only remaining uploads, preserving fixed context metadata',async t=>{
 const f=fixture(t);await assert.rejects(archiveTaskOutputs(f.store,f.run,f.task,f.rpc,'local'),/reply_lost/);
 assert.equal(f.task.state,'archiving');assert.equal(f.store.artifacts.view(f.manifest.collectionId).files.filter(f=>f.state==='available').length,1);
 const resumed=f.reopen();await archiveTaskOutputs(f.store,resumed,resumed.tasks[0],f.rpc,'local');
 assert.equal(resumed.tasks[0].state,'succeeded');assert.equal(resumed.tasks[0].artifact.text,'final summary');
 assert.deepEqual(f.calls,['artifacts.collect','artifacts.upload','artifacts.upload']);assert.equal(archivedFileContext(f.store,resumed.tasks[0]).length,2);
 assert.doesNotMatch(JSON.stringify(resumed),/uploadToken|uploadPath/);
});
test('offline scheduler expires uncollected archive and settles Run without restarting Agent',async t=>{
 const f=fixture(t);f.task.archiveDeadline=new Date(Date.now()-1).toISOString();f.store.save(f.run);
 const engine=new DemoEngine(f.store,{online:()=>false,call:async()=>{assert.fail('offline RPC');}});await engine.tick();
 assert.equal(f.task.state,'failed');assert.equal(f.task.error,'artifact_archive_deadline');assert.equal(f.run.state,'failed');
});
test('cancel during archiving wins over available files even with device offline',async t=>{
 const f=fixture(t);await assert.rejects(archiveTaskOutputs(f.store,f.run,f.task,f.rpc,'local'),/reply_lost/);
 f.run.cancelRequested=true;const engine=new DemoEngine(f.store,{online:()=>false,call:async()=>assert.fail('offline RPC')});await engine.tick();
 assert.equal(f.task.state,'cancelled');assert.equal(f.run.state,'cancelled');assert.equal(f.store.artifacts.view(f.manifest.collectionId).files[0].state,'available');
});
test('deadline permits success when all required files are available and optional upload remains incomplete',async t=>{
 const f=fixture(t);
 // Publish only the required summary, as if the device disconnected before the optional file.
 f.store.artifacts.register({runId:f.run.id,taskId:f.task.id,attemptId:'attempt',deviceId:null},f.manifest,f.manifest.outputs);
 const p=f.store.artifacts.permit(f.manifest.collectionId,'file-01');await f.store.artifacts.upload(f.manifest.collectionId,'file-01',p.token,(async function*(){yield Buffer.from('final summary');})(),async()=>{});
 f.task.artifactCollectionId=f.manifest.collectionId;f.task.archiveDeadline=new Date(Date.now()-1).toISOString();f.store.save(f.run);
 await new DemoEngine(f.store,{online:()=>false,call:async()=>assert.fail('offline RPC')}).tick();
 assert.equal(f.run.state,'succeeded');assert.equal(f.task.artifact.text,'final summary');assert.equal(f.store.artifacts.view(f.manifest.collectionId).complete,false);
 assert.deepEqual(archivedFileContext(f.store,f.task).map(f=>f.path),['result.md']);
});

function stoppedSource(f,stopped=true){
 const scope=f.task.command.command.scope,at='2026-09-28T00:00:00.000Z';
 f.store.save(f.run);
 return {protocolVersion:1,scope,scannedThroughSeq:3,repair:{policyVersion:1,phase:'exhausted',startedAt:1000,deadline:601000,attempts:6,nextRetryAt:601000,afterSeq:3,targetSeq:3,lastError:null},stop:{stopId:'stop',scope,reason:'observation_failure',requestedAt:at,attempts:1,nextAttemptAt:0,receipt:{protocolVersion:1,scope,stopId:'stop',reason:'observation_failure',acceptedAt:at,stoppedAt:stopped?at:null}}};
}
test('confirmed fault stop keeps partial files across lost ACK and restart, never promoting failure to success',async t=>{
 const f=fixture(t);f.store.sources.receive(f.task.id,stoppedSource(f));
 f.store.observation.record(f.task.id,'attempt','observation_failure',0,null);
 assert.equal(beginEvidenceClosure(f.store,f.run,f.task),true);const closure={...f.task.evidenceClosure},deadline=f.task.archiveDeadline;
 await assert.rejects(archiveTaskOutputs(f.store,f.run,f.task,f.rpc,'local'),/reply_lost/);
 const run=f.reopen(),task=run.tasks[0];assert.deepEqual(task.evidenceClosure,closure);assert.equal(task.archiveDeadline,deadline);
 assert.equal(beginEvidenceClosure(f.store,run,task,Date.now()+60000),true);assert.equal(task.archiveDeadline,deadline);
 await archiveTaskOutputs(f.store,run,task,f.rpc,'local');
 assert.equal(task.state,'failed');assert.equal(task.error,'evidence_unavailable');assert.equal(task.artifact,null);
 assert.equal(archivedFileContext(f.store,task).length,2);assert.equal(f.store.observation.get(task.id,'attempt').state,'open');
});
test('unconfirmed stop cannot close missing evidence, and offline expiry preserves the failure reason',async t=>{
 const f=fixture(t),source=stoppedSource(f,false);f.store.sources.receive(f.task.id,source);
 assert.equal(beginEvidenceClosure(f.store,f.run,f.task),false);assert.equal(f.task.evidenceClosure,undefined);
 f.store.sources.receive(f.task.id,{...source,stop:{...source.stop,receipt:{...source.stop.receipt,stoppedAt:source.stop.requestedAt}}});
 f.store.observation.record(f.task.id,'attempt','observation_failure',0,null);
 assert.equal(beginEvidenceClosure(f.store,f.run,f.task,Date.now()-16*60000),true);
 await new DemoEngine(f.store,{online:()=>false,call:async()=>assert.fail('offline RPC')}).tick();
 assert.equal(f.run.state,'failed');assert.equal(f.task.error,'evidence_unavailable');assert.equal(f.task.artifact,null);
});
test('partial closure cannot collect artifacts using another Attempt stop receipt',async t=>{
 const f=fixture(t);f.store.sources.receive(f.task.id,stoppedSource(f));beginEvidenceClosure(f.store,f.run,f.task);
 f.task.evidenceClosure={...f.task.evidenceClosure,attemptId:'foreign'};
 await assert.rejects(archiveTaskOutputs(f.store,f.run,f.task,f.rpc,'local'),/evidence_closure_unconfirmed/);assert.deepEqual(f.calls,[]);
});

test('failed closure persistence cannot leave an in-memory failure conclusion or deadline',t=>{
 const f=fixture(t);f.store.sources.receive(f.task.id,stoppedSource(f));const before=structuredClone(f.run);
 f.store.db.exec("CREATE TEMP TRIGGER fail_closure BEFORE UPDATE ON demo_runs BEGIN SELECT RAISE(ABORT,'fixture_failure');END");
 assert.throws(()=>beginEvidenceClosure(f.store,f.run,f.task),/fixture_failure/);assert.deepEqual(f.run,before);
 assert.equal(JSON.parse(f.store.db.prepare('SELECT record FROM demo_attempts WHERE attempt_id=?').get('attempt').record).evidenceClosure,undefined);
});

test('failure seal closure keeps partial outputs through upload ACK loss and restart',async t=>{
 const f=fixture(t);f.task.state='unknown';f.store.save(f.run);
 const scope=f.task.command.command.scope,at=new Date().toISOString(),loss={protocolVersion:1,lossId:'loss',scope,revision:1,detectedAt:at,stage:'native_stream',reason:'protocol_or_transport_failure',seqRange:null,impact:'unknown'};
 f.store.seals.receive(f.task.id,scope,{protocolVersion:2,sealId:'seal',scope,finalSeq:2,exitSeq:2,sealedAt:at,stoppedAt:at,outcome:'failed',coverage:'mapped_events_only',loss});
 const {reviewFailedEvidence}=await import('../../../packages/orchestration/src/runtime/failed-evidence.ts');
 reviewFailedEvidence(f.store,f.run,f.task,false,0);reviewFailedEvidence(f.store,f.run,f.task,false,600001);
 assert.equal(beginEvidenceClosure(f.store,f.run,f.task),true);assert.equal(f.task.evidenceClosure.basis,'failure_seal');
 await assert.rejects(archiveTaskOutputs(f.store,f.run,f.task,f.rpc,'local'),/reply_lost/);
 const run=f.reopen(),task=run.tasks[0];await archiveTaskOutputs(f.store,run,task,f.rpc,'local');
 assert.equal(task.state,'failed');assert.equal(task.error,'evidence_unavailable');assert.equal(task.artifact,null);assert.equal(archivedFileContext(f.store,task).length,2);
});
