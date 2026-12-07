import {syncSourceGapReports} from './source-gap-reports.ts';
import type {DatabaseSync} from 'node:sqlite';
import {parseSourceRecheck,sameHostScope} from '@agent-console/contracts';
import type {DemoCall,ObservationRecheck} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
import {RunControlRefusal} from './run-control-refusal.ts';
import {beginDomainTransaction} from './transaction.ts';
type PlatformSourceRecheck=ObservationRecheck;
export class PlatformSourceRechecks {
 private db:DatabaseSync;
 private changed:((taskId:string,attemptId:string)=>void)|undefined;
 constructor(db:DatabaseSync,changed?:((taskId:string,attemptId:string)=>void)){this.changed=changed;this.db=db;db.exec('CREATE TABLE IF NOT EXISTS observation_rechecks(request_id TEXT PRIMARY KEY,task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,record TEXT NOT NULL)');}
 get(id:string):PlatformSourceRecheck|null{const row=this.db.prepare('SELECT record FROM observation_rechecks WHERE request_id=?').get(id);return row?JSON.parse(String(row.record)):null;}
 latest(taskId:string,attemptId:string):PlatformSourceRecheck|null{const row=this.db.prepare('SELECT record FROM observation_rechecks WHERE task_id=? AND attempt_id=? ORDER BY rowid DESC LIMIT 1').get(taskId,attemptId);return row?JSON.parse(String(row.record)):null;}
 save(r:PlatformSourceRecheck){const tx=beginDomainTransaction(this.db);try{this.db.prepare('INSERT INTO observation_rechecks VALUES(?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET record=excluded.record').run(r.requestId,r.taskId,r.attemptId,JSON.stringify(r));this.changed?.(r.taskId,r.attemptId);tx.commit();}catch(error){tx.rollback();throw error;}}
 request(store:DemoStore,runId:string,value:unknown,actorId:string,now=Date.now()):PlatformSourceRecheck {
  const v=value as {requestId:string;taskId:string;attemptId:string};
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join()!=='attemptId,requestId,taskId'||Object.values(v).some(s=>typeof s!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s)))throw Error('invalid_recheck_request');
  const run=store.get(runId),task=run.tasks.find(t=>t.id===v.taskId);if(!task)throw Error('task_not_found');
  const attempt=store.attempt(v.taskId,v.attemptId);if(task.node.api||!attempt.command)throw Error('recheck_source_unavailable');
  const tx=beginDomainTransaction(this.db);try{
   const old=this.get(v.requestId);if(old){if(old.runId!==runId||old.taskId!==v.taskId||old.attemptId!==v.attemptId||old.actorId!==actorId)throw Error('recheck_request_conflict');tx.commit();return old;}
   if(store.nodeHistory.get(v.taskId,v.attemptId))throw new RunControlRefusal('execution_history_expired');
   const prior=this.latest(v.taskId,v.attemptId);if(prior&&['queued','collecting'].includes(prior.state)&&prior.deadline>now)throw Error('recheck_already_active');
   const r:PlatformSourceRecheck={...v,runId,actorId,state:'queued',requestedAt:now,deadline:now+600000,nextPollAt:now,node:null,finishedAt:null,error:null};this.save(r);tx.commit();return r;
  }catch(error){tx.rollback();throw error;}
 }
 claim(now=Date.now()):PlatformSourceRecheck[]{
  const tx=beginDomainTransaction(this.db);try{
   const due:PlatformSourceRecheck[]=[];
   for(const row of this.db.prepare("SELECT record FROM observation_rechecks WHERE json_extract(record,'$.state') IN ('queued','collecting') ORDER BY json_extract(record,'$.nextPollAt'),rowid").all()){
    const r=JSON.parse(String(row.record)) as PlatformSourceRecheck;
    if(now>=r.deadline){r.state='failed';r.error='source_unavailable';r.finishedAt=now;this.save(r);}
    else if(due.length<4&&now>=r.nextPollAt){r.nextPollAt=now+5000;this.save(r);due.push(r);}
   }
   tx.commit();return due;
  }catch(error){tx.rollback();throw error;}
 }
}
/** One node query and one actual event page per request; no native execution or artifact writes. */
export async function processSourceRechecks(store:DemoStore,connection:(run:DemoRun,task:DemoTask)=>{online():boolean;call(call:DemoCall):Promise<any>},now=Date.now()):Promise<void>{
 for(const r of store.sourceRechecks.claim(now)){
  try{
   const run=store.get(r.runId),task=run.tasks.find(t=>t.id===r.taskId);if(!task)throw Error('task_not_found');
   const attempt=store.attempt(task.id,r.attemptId),scope=attempt.command.command.scope,rpc=connection(run,task);
   if(!rpc.online())throw Error('source_unavailable');
   const node=parseSourceRecheck(await rpc.call({operation:'task.observation.recheck',payload:{taskId:r.taskId,attemptId:r.attemptId,requestId:r.requestId}}));
   if(node.requestId!==r.requestId||!sameHostScope(node.scope,scope))throw Error('event_scope_mismatch');
   if(r.node&&(r.node.requestedAt!==node.requestedAt||r.node.deadline!==node.deadline||node.scannedThroughSeq<r.node.scannedThroughSeq||node.failures<r.node.failures||['completed','failed'].includes(r.node.state)&&JSON.stringify(node)!==JSON.stringify(r.node)))throw Error('invalid_source_recheck');
   r.node=node;r.state='collecting';r.error=null;store.sourceRechecks.save(r);
   // Inspect only daemon capability here. Historical reports still bind to the requested original scope.
   if(!store.sourceGapReports.get(r.taskId,r.attemptId)){
    try{const current=await rpc.call({operation:'task.inspect',payload:{taskId:r.taskId}});if(current.host?.observationGapProtocol===1)store.sourceGapReports.observe(r.taskId,r.attemptId,0);}
    catch(error){if(error instanceof Error&&error.message==='worker_lease_lost')throw error;}
   }
   await syncSourceGapReports(store,r.taskId,r.attemptId,rpc,now);
   const page=await rpc.call({operation:'task.events.window',payload:{taskId:r.taskId,attemptId:r.attemptId,limit:64}});
   const receipt=['succeeded','failed','cancelled','skipped'].includes(attempt.state)?store.ingestArchivedWindow(run,r.taskId,r.attemptId,page):store.ingest(run,task,page);
   if(!receipt||!page.window)throw Error('invalid_event_window');
   await rpc.call({operation:'task.events.ack',payload:{taskId:r.taskId,attemptId:r.attemptId,receipt}});
   if((node.state==='completed'||node.state==='failed')&&page.window.nextSeq===page.window.lastSeq){r.state=node.state;r.finishedAt=now;r.error=node.diagnostic;}
   store.sourceRechecks.save(r);
  }catch(error){
   if(error instanceof Error&&error.message==='worker_lease_lost')throw error;
   const code=error instanceof Error?error.message:'';
   const unsupported=['unsupported_operation','unsupported_control_operation','execution_operation_forbidden','demo_operation_forbidden','invalid_daemon_command','invalid_operation','invalid_control_operation'].includes(code);
   const conflict=['seal_conflict','event_conflict','event_scope_mismatch','invalid_source_recheck','invalid_event_window','recheck_request_conflict','recheck_already_active','recheck_source_unavailable'].includes(code);
   const forbidden=['execution_authorization_changed','execution_task_not_bound','device_revoked'].includes(code);
   r.error=code==='execution_history_expired'?'execution_history_expired':forbidden?'source_recheck_forbidden':unsupported?'source_recheck_unsupported':conflict?'observation_conflict':'source_unavailable';
   if(unsupported||conflict||forbidden||code==='execution_history_expired'){r.state='failed';r.finishedAt=now;}
   store.sourceRechecks.save(r);
  }
 }
}
