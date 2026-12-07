import {readApprovalEvidence} from '@agent-console/local-runtime';
import { publishSkillDirectory, HostJournal, readHostDescriptor, connectHostControl } from '@agent-console/local-runtime';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync,existsSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
const entry=fileURLToPath(new URL('../src/execution-host.ts',import.meta.url));
const fake=fileURLToPath(new URL('./fixtures/codex-server.mjs',import.meta.url));
async function run(t,mode='allow',options={}){
 const dir=mkdtempSync(join(tmpdir(),'fleet-host-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const cwd=join(realpathSync(dir),'work');mkdirSync(cwd);
 if(mode==='read-skill')publishSkillDirectory(join(cwd,'.fleet-skills','skill-test','v1'),[{path:'SKILL.md',content:Buffer.from('attachment-only-proof').toString('base64')}]);const stateDirectory=join(dir,'state');
 const config={scope:{hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'},cwd,stateDirectory,allowedFiles:[join(cwd,'out.txt')],prompt:'fixture',executionTimeoutMs:6000,approvalWaitMs:options.wait??1000,nativeCommand:{file:process.execPath,args:[fake,mode]}};
 if(mode==='read-skill')config.skills=[{id:'test',revision:1}];
 if(options.existing)mkdirSync(stateDirectory);
 if(options.ipc)config.controlTransport='ipc';
 if(options.agentKind==='claude') { config.agentKind='claude';config.nativeCommand.args=[fileURLToPath(new URL('./fixtures/claude-server.mjs',import.meta.url)),mode]; }
 const path=join(dir,'config.json');writeFileSync(path,JSON.stringify(config));
 const child=spawn(process.execPath,[options.stopDenied?fileURLToPath(new URL('./fixtures/host-stop-denied.mjs',import.meta.url)):entry,path],{stdio:['pipe','pipe','pipe']});let err='';child.stderr.on('data',s=>err+=s);const seen=[];
 const reader=createInterface({input:child.stdout});reader.on('line',line=>{
  const e=JSON.parse(line);seen.push(e);if(options.onEvent)options.onEvent(e,{stateDirectory,child,scope:config.scope});
  if(e.type==='approval.requested'){
   if(mode.startsWith('tail-')||['read-skill','allow','deny','linger-success','linger-killed'].includes(mode))child.stdin.write(JSON.stringify({protocolVersion:1,scope:e.request.scope,responseId:'response-1',expectedRevision:1,decision:mode==='deny'?'deny':'allow'})+'\n');
   else if(mode==='disconnect')child.stdin.end();
   else if(mode==='wrong-scope')child.stdin.write(JSON.stringify({protocolVersion:1,scope:{...e.request.scope,attemptId:'wrong'},responseId:'response-1',expectedRevision:1,decision:'allow'})+'\n');
  }
 });
 const timer=setTimeout(()=>child.kill('SIGKILL'),12000);
 const code=await new Promise(resolve=>child.on('close',resolve));clearTimeout(timer);
 let events=[];if(existsSync(join(stateDirectory,'events.sqlite'))){const db=new DatabaseSync(join(stateDirectory,'events.sqlite'));events=db.prepare('select seq,payload from events order by seq').all().map(r=>({seq:r.seq,...JSON.parse(r.payload)}));db.close();}
 return {code,err,events,cwd,stateDirectory,seen};
}
test('independent host persists allow, native evidence and exit with actual output',async t=>{
 const r=await run(t);assert.equal(r.code,0,r.err);assert.equal(readFileSync(join(r.cwd,'out.txt'),'utf8'),'fixture\n');
 assert.ok(r.events.some(e=>e.type==='approval.evidence'));assert.ok(r.events.some(e=>e.type==='native.exited'&&e.code===0));
 assert.deepEqual(r.events.map(e=>e.seq),r.events.map((_,i)=>i+1));
 const db=new DatabaseSync(join(r.stateDirectory,'approvals.sqlite'));assert.equal(JSON.parse(db.prepare('select snapshot from approvals').get().snapshot).status,'applied');db.close();
});
test('deny does not write and interrupted turn is recorded independently of process exit',async t=>{
 const r=await run(t,'deny');assert.equal(r.code,0,r.err);assert.ok(!existsSync(join(r.cwd,'out.txt')));assert.ok(r.events.some(e=>e.type==='execution.ended'&&e.status==='interrupted'));
});
test('completed native parent retains success only after inherited helper cleanup is confirmed',{skip:process.platform==='win32'},async t=>{
 const r=await run(t,'linger-success');assert.equal(r.code,0,r.err);
 assert.ok(r.events.some(e=>e.type==='native.cleanup'&&e.reason==='native_stop_unconfirmed'));
 assert.ok(r.events.some(e=>e.type==='native.exited'&&e.code===0&&e.signal===null));
 assert.ok(!r.events.some(e=>e.type==='host.failed'));
 const pid=Number(readFileSync(join(r.cwd,'worker-pid.txt'),'utf8'));
 assert.throws(()=>process.kill(pid,0),e=>e.code==='ESRCH');
});
test('completed turn with a parent requiring termination remains failed',async t=>{
 const r=await run(t,'linger-killed');assert.equal(r.code,1,r.err);
 assert.ok(r.events.some(e=>e.type==='native.cleanup'));
 assert.ok(r.events.some(e=>e.type==='host.failed'&&e.reason==='native_shutdown_failed'));
 assert.ok(!r.events.some(e=>e.type==='native.exited'));
});
test('controller EOF keeps host running until local approval deadline stops the turn',async t=>{
 const r=await run(t,'disconnect',{wait:300});assert.equal(r.code,0,r.err);assert.ok(!existsSync(join(r.cwd,'out.txt')));
 assert.ok(r.events.some(e=>e.type==='controller.disconnected'));assert.ok(r.events.some(e=>e.type==='execution.ended'&&e.status==='interrupted'));
 const db=new DatabaseSync(join(r.stateDirectory,'approvals.sqlite'));assert.equal(JSON.parse(db.prepare('select snapshot from approvals').get().snapshot).status,'expired');assert.equal(db.prepare("select status from approval_outbox where kind='stop'").get().status,'done');db.close();
});
test('wrong Attempt response is rejected without approving and times out',async t=>{
 const r=await run(t,'wrong-scope',{wait:300});assert.equal(r.code,0,r.err);assert.ok(r.events.some(e=>e.type==='control.rejected'));assert.ok(!existsSync(join(r.cwd,'out.txt')));
});
test('unsupported native interaction terminates host without granting',async t=>{
 const r=await run(t,'unsupported');assert.equal(r.code,1);assert.ok(r.events.some(e=>e.type==='host.failed'));assert.ok(!existsSync(join(r.cwd,'out.txt')));
});
test('native state initialization failure is classified before approval without exposing stderr',async t=>{
 const r=await run(t,'state-unavailable');assert.equal(r.code,1);
 const failure=r.events.find(e=>e.type==='host.failed');assert.equal(failure.reason,'native_state_unavailable');assert.equal(failure.code,1);assert.ok(failure.stderrBytes>0);
 assert.ok(!r.events.some(e=>e.type==='approval.requested'));assert.doesNotMatch(JSON.stringify(r.events),/private fixture secret|account-state/);
});
test('existing host directory refuses startup',async t=>{
 const r=await run(t,'allow',{existing:true});assert.equal(r.code,1);assert.equal(r.events.length,0);assert.ok(!existsSync(join(r.cwd,'out.txt')));
});
test('Claude uses the common host and actual MCP helper for allow and immutable Write input',async t=>{
 const r=await run(t,'allow',{agentKind:'claude'});assert.equal(r.code,0,r.err);assert.equal(readFileSync(join(r.cwd,'out.txt'),'utf8'),'fixture\n');
 assert.ok(r.events.some(e=>e.type==='approval.evidence'));assert.deepEqual(r.seen,r.events);
 const db=new DatabaseSync(join(r.stateDirectory,'approvals.sqlite'));assert.equal(JSON.parse(db.prepare('select snapshot from approvals').get().snapshot).status,'applied');db.close();
 assert.ok(!existsSync(join(r.stateDirectory,'claude-permission.json')));
});
test('Claude denial may end normally but never produces approval evidence or an artifact',async t=>{
 const r=await run(t,'deny',{agentKind:'claude'});assert.equal(r.code,0,r.err);assert.ok(!existsSync(join(r.cwd,'out.txt')));
 assert.ok(r.events.some(e=>e.type==='tool.finished'&&e.status==='failed'));assert.ok(r.events.some(e=>e.type==='execution.ended'&&e.status==='completed'));
 assert.ok(!r.events.some(e=>e.type==='approval.evidence'));
});
for(const mode of ['disconnect','wrong-scope'])test(`Claude ${mode} expires locally and confirms process stop`,async t=>{
 const r=await run(t,mode,{agentKind:'claude',wait:300});assert.equal(r.code,0,r.err);assert.ok(!existsSync(join(r.cwd,'out.txt')));
 assert.ok(r.events.some(e=>e.type==='execution.ended'&&e.status==='interrupted'));
 const db=new DatabaseSync(join(r.stateDirectory,'approvals.sqlite'));assert.equal(JSON.parse(db.prepare('select snapshot from approvals').get().snapshot).status,'expired');assert.equal(db.prepare("select status from approval_outbox where kind='stop'").get().status,'done');db.close();
});
for(const mode of ['outside','unsupported','wrong-session','missing-result'])test(`Claude rejects ${mode} without file approval`,async t=>{
 const r=await run(t,mode,{agentKind:'claude'});assert.equal(r.code,1,r.err);assert.ok(!r.events.some(e=>e.type==='approval.requested'));assert.ok(!existsSync(join(r.cwd,'out.txt')));
});

for (const agentKind of ['codex','claude']) test(`${agentKind} process bridge reads staged content into output and records only receipt`,async t=>{
 const r=await run(t,'read-skill',{agentKind});assert.equal(r.code,0,r.err);
 assert.equal(readFileSync(join(r.cwd,'out.txt'),'utf8'),'attachment-only-proof');
 const read=r.events.filter(e=>e.type==='skill.read');assert.equal(read.length,1);
 assert.equal(read[0].path,'skill-test/v1/SKILL.md');assert.equal(read[0].characters,21);
 assert.doesNotMatch(JSON.stringify(read),/attachment-only-proof/);
});

test('turn end leaves stop outbox unconfirmed until actual native exit',async t=>{
 let stateAtTurnEnd;
 const r=await run(t,'delay-stop',{wait:300,onEvent(event,{stateDirectory}){
  if(event.type==='execution.ended'){
   const db=new DatabaseSync(join(stateDirectory,'approvals.sqlite'),{readOnly:true});
   try{stateAtTurnEnd=db.prepare("select status from approval_outbox where kind='stop'").get().status;}finally{db.close();}
  }
 }});
 assert.equal(r.code,0,r.err);assert.notEqual(stateAtTurnEnd,undefined);assert.notEqual(stateAtTurnEnd,'done');
 const ended=r.events.find(e=>e.type==='execution.ended'),exit=r.events.find(e=>e.type==='native.exited');assert.ok(exit.seq>ended.seq);
 assert.equal(exit.stopBoundary,process.platform==='win32'?'windows_job':'process_group');
 const db=new DatabaseSync(join(r.stateDirectory,'approvals.sqlite'),{readOnly:true});try{assert.equal(db.prepare("select status from approval_outbox where kind='stop'").get().status,'done');}finally{db.close();}
});

test('IPC cancellation does not claim stopped after turn end while native process is still alive',async t=>{
 let inspection;
 const r=await run(t,'delay-stop',{wait:300,ipc:true,onEvent(event,{stateDirectory,scope}){
  if(event.type==='execution.ended'){
   inspection=(async()=>{
    const client=await connectHostControl(readHostDescriptor(stateDirectory,scope),scope);
    try{
     const acquired=await client.request({operation:'acquire',payload:{expectedGeneration:0}});
     const result=await client.request({operation:'cancel',payload:{generation:acquired.generation,cancellationId:'late-cancel'}});
     assert.equal(result.accepted,true);assert.equal(result.stopped,false);
     assert.equal((await client.request({operation:'inspect',payload:{}})).observation,'host_connected');
    }finally{client.close();}
   })();void inspection.catch(()=>{});
  }
 }});
 assert.ok(inspection);await inspection;assert.equal(r.code,0,r.err);assert.ok(r.events.some(e=>e.type==='native.exited'));
});
test('unverifiable process stop persists unknown rather than a terminal failure', {skip:process.platform==='win32'},async t=>{
 const r=await run(t,'state-unavailable',{stopDenied:true});assert.equal(r.code,1);
 assert.ok(r.events.some(e=>e.type==='host.stop_unknown'&&e.reason==='native_stop_unconfirmed'));
 assert.equal(r.events.some(e=>['native.exited','host.failed'].includes(e.type)),false);
 const journal=new HostJournal(join(r.stateDirectory,'events.sqlite'),{hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'},true);
 try{assert.equal(journal.snapshot(false).observation,'execution_unknown');assert.equal(journal.snapshot(false).exit,null);}finally{journal.close();}
});

for(const mode of ['tail-invalid-json','tail-truncated','tail-invalid-protocol'])test(`completed Codex turn cannot hide ${mode}`,async t=>{
 const r=await run(t,mode);assert.equal(r.code,1,r.err);
 assert.ok(r.events.some(e=>e.type==='execution.ended'&&e.status==='completed'));
 assert.ok(r.events.some(e=>e.type==='host.failed'&&e.reason==='execution_or_observation_failure'));
 assert.ok(!r.events.some(e=>e.type==='native.exited'));assert.doesNotMatch(JSON.stringify(r.events),/PRIVATE_TAIL_DATA/);
 const journal=new HostJournal(join(r.stateDirectory,'events.sqlite'),{hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'},true);try{assert.equal(journal.readSeal().protocolVersion,2);assert.deepEqual(journal.readSeal().loss,journal.observationLoss());assert.equal(journal.observationLoss().seqRange,null);assert.equal(journal.observationLoss().reason,'protocol_or_transport_failure');assert.doesNotMatch(JSON.stringify(journal.observationLoss()),/PRIVATE_TAIL_DATA/);}finally{journal.close();}
});
test('valid output after turn completion is persisted before normal native exit',async t=>{
 const r=await run(t,'tail-notice');assert.equal(r.code,0,r.err);
 const tail=r.events.find(e=>e.type==='observation.notice'&&e.method==='fixture/tail'),exit=r.events.find(e=>e.type==='native.exited');
 assert.ok(tail);assert.ok(exit);assert.ok(tail.seq<exit.seq);assert.doesNotMatch(JSON.stringify(r.events),/PRIVATE_TAIL_DATA/);
});

test('normal host seals only after valid tail consumption and control channel shutdown',async t=>{
 const r=await run(t,'tail-notice',{ipc:true});assert.equal(r.code,0,r.err);
 const scope={hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'};
 const journal=new HostJournal(join(r.stateDirectory,'events.sqlite'),scope,true);
 try{const seal=journal.readSeal();assert.ok(seal);assert.equal(seal.finalSeq,r.events.at(-1).seq);assert.equal(seal.exitSeq,r.events.find(e=>e.type==='native.exited').seq);assert.deepEqual(seal.scope,scope);assert.equal(existsSync(join(r.stateDirectory,'host-control.json')),false);}finally{journal.close();}
});

test('Claude malformed tail reports unknown pre-sequence loss without exposing output',async t=>{
 const r=await run(t,'tail-invalid-json',{agentKind:'claude'});assert.equal(r.code,1,r.err);
 const journal=new HostJournal(join(r.stateDirectory,'events.sqlite'),{hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'},true);
 try{assert.equal(journal.readSeal().protocolVersion,2);assert.equal(journal.observationLoss().impact,'unknown');assert.equal(journal.observationLoss().seqRange,null);assert.doesNotMatch(JSON.stringify(journal.observationLoss()),/PRIVATE_TAIL_DATA/);}finally{journal.close();}
 assert.ok(r.events.some(e=>e.type==='host.failed'));assert.ok(!r.events.some(e=>e.type==='native.exited'));
});
test('loss report persistence failure never bypasses native termination',async t=>{
 const r=await run(t,'tail-invalid-json',{onEvent:(event,{stateDirectory})=>{if(event.type==='approval.requested'){const db=new DatabaseSync(join(stateDirectory,'events.sqlite'));db.exec("CREATE TRIGGER fail_loss BEFORE INSERT ON observation_loss BEGIN SELECT RAISE(ABORT,'fixture_failure');END");db.close();}}});
 assert.equal(r.code,1);assert.ok(r.events.some(e=>e.type==='host.failed'));assert.ok(!r.events.some(e=>e.type==='host.stop_unknown'));
 const journal=new HostJournal(join(r.stateDirectory,'events.sqlite'),{hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'},true);try{assert.equal(journal.readSeal(),null);}finally{journal.close();}
});

for(const agentKind of ['codex','claude'])test(`${agentKind} process seals independently readable control and approval evidence`,async t=>{
 const r=await run(t,'allow',{agentKind});assert.equal(r.code,0,r.err);const scope={hostInstanceId:'host-1',attemptId:'attempt-1',sessionBindingId:'session-1'};
 const journal=new HostJournal(join(r.stateDirectory,'events.sqlite'),scope,true);try{
  const manifest=journal.evidenceManifest();assert.ok(manifest);assert.equal(manifest.sealId,journal.readSeal().sealId);assert.equal(manifest.finalSeq,journal.lastSeq());assert.equal(journal.snapshot(false).controlEvidenceProtocol,1);
  const evidence=readApprovalEvidence(join(r.stateDirectory,'approvals.sqlite'),scope);assert.deepEqual(evidence.seal,manifest.approvals);assert.equal(evidence.page.records.at(-1).state.status,'applied');assert.equal(evidence.page.records.at(-1).outbox[0].status,'done');
  const control=journal.evidencePage();assert.ok(control.records.some(r=>r.eventType==='approval.requested'));assert.ok(control.records.some(r=>r.eventType==='execution.ended'&&r.event.status==='completed'));
  const {verifyExecutionEvidence}=await import('../../../packages/orchestration/src/runtime/execution-evidence-verifier.ts');
  const decisions=Object.fromEntries(evidence.page.records.filter(r=>r.state.response).map(r=>[r.state.request.scope.interactionId,r.state.response]));
  const assessment=verifyExecutionEvidence({manifest,seal:journal.readSeal(),controls:control.records,approvals:evidence.page.records,events:r.events,decisions,sourceFailure:false,conflict:false});assert.equal(assessment.state,'verified',JSON.stringify({assessment,control:control.records,approval:evidence.page.records}));
 }finally{journal.close();}
});
