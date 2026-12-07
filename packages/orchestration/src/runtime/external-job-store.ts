import { beginDomainTransaction } from './transaction.ts';
import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {parseExternalJobRequest,parseExternalJobSnapshot} from '@agent-console/contracts';
import type {ExternalJobRequest,ExternalJobSnapshot,JobJson} from '@agent-console/contracts';

export interface ExternalCapabilityRef {id:string;revision:number;endpointId:string;remoteCapability:string}
export interface ExternalJobInput {runId:string;taskId:string;attemptId:string;capability:ExternalCapabilityRef;input:Record<string,JobJson>;deadline:number}
export interface ExternalJobRecord {
  id:string;teamId:string;runId:string;taskId:string;attemptId:string;capability:ExternalCapabilityRef;
  request:ExternalJobRequest;deadline:number;createdAt:number;updatedAt:number;
  state:'queued'|'unknown'|'running'|'cancelling'|'succeeded'|'failed'|'cancelled';
  submitted:boolean;jobId:string|null;cancelRequested:boolean;cancelSent:boolean;cancellationId:string;
  observedAt?:number;snapshot:ExternalJobSnapshot|null;error:string|null;failures:number;nextPollAt:number;
}
export interface ExternalJobClaim {job:ExternalJobRecord;token:string;operation:'submit'|'lookup'|'poll'|'cancel'}
const terminal=new Set(['succeeded','failed','cancelled']);
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[\w.-]{1,128}$/.test(v);
export class ExternalJobStore {
  readonly #db:DatabaseSync;readonly #team:string;
  constructor(db:DatabaseSync,teamId:string){
    if(!validId(teamId))throw Error('external_team_invalid');this.#db=db;this.#team=teamId;
    db.exec(`CREATE TABLE IF NOT EXISTS external_jobs(team_id TEXT NOT NULL,id TEXT NOT NULL,task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,record TEXT NOT NULL,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(team_id,id),UNIQUE(team_id,task_id,attempt_id));
      CREATE TABLE IF NOT EXISTS external_job_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,team_id TEXT NOT NULL,job_id TEXT NOT NULL,at INTEGER NOT NULL,action TEXT NOT NULL,state TEXT NOT NULL);`);
  }
  #transaction<T>(work:()=>T):T {const transaction=beginDomainTransaction(this.#db);try{const result=work();transaction.commit();return result;}catch(error){transaction.rollback();throw error;}}
  #row(id:string){return this.#db.prepare('SELECT record,lease_token,lease_until FROM external_jobs WHERE team_id=? AND id=?').get(this.#team,id);}
  get(id:string):ExternalJobRecord {const row=this.#row(id);if(!row)throw Error('external_job_not_found');return JSON.parse(String(row.record));}
  findAttempt(taskId:string,attemptId:string):ExternalJobRecord|null {const row=this.#db.prepare('SELECT record FROM external_jobs WHERE team_id=? AND task_id=? AND attempt_id=?').get(this.#team,taskId,attemptId);return row?JSON.parse(String(row.record)):null;}
  #save(job:ExternalJobRecord){this.#db.prepare('UPDATE external_jobs SET record=? WHERE team_id=? AND id=?').run(JSON.stringify(job),this.#team,job.id);}
  #event(job:ExternalJobRecord,action:string,now:number){this.#db.prepare('INSERT INTO external_job_events(team_id,job_id,at,action,state) VALUES(?,?,?,?,?)').run(this.#team,job.id,now,action,job.state);}
  events(id:string,after=0,limit=100){this.get(id);if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('external_event_query_invalid');return this.#db.prepare('SELECT sequence,at,action,state FROM external_job_events WHERE team_id=? AND job_id=? AND sequence>? ORDER BY sequence LIMIT ?').all(this.#team,id,after,limit);}
  create(input:ExternalJobInput,now=Date.now()):ExternalJobRecord {
    const c=input?.capability;
    if(!input||!validId(input.runId)||!validId(input.taskId)||!validId(input.attemptId)||!c||!validId(c.id)||!validId(c.endpointId)||!Number.isSafeInteger(c.revision)||c.revision<1||Object.keys(c).some(k=>!['id','revision','endpointId','remoteCapability'].includes(k))||Object.keys(input).some(k=>!['runId','taskId','attemptId','capability','input','deadline'].includes(k))||!Number.isSafeInteger(input.deadline))throw Error('external_job_input_invalid');
    const request=parseExternalJobRequest({protocolVersion:1,requestId:randomUUID(),capability:c.remoteCapability,input:input.input});
    return this.#transaction(()=>{
      const old=this.#db.prepare('SELECT record FROM external_jobs WHERE team_id=? AND task_id=? AND attempt_id=?').get(this.#team,input.taskId,input.attemptId);
      if(old){const job:ExternalJobRecord=JSON.parse(String(old.record));if(job.runId!==input.runId||JSON.stringify(job.capability)!==JSON.stringify(c)||JSON.stringify(job.request.input)!==JSON.stringify(request.input)||job.deadline!==input.deadline)throw Error('external_job_conflict');return job;}
      if(input.deadline<=now||input.deadline>now+86400000)throw Error('external_job_input_invalid');
      if(this.#db.prepare("SELECT 1 FROM external_jobs WHERE team_id=? AND task_id=? AND json_extract(record,'$.state') NOT IN ('succeeded','failed','cancelled') LIMIT 1").get(this.#team,input.taskId))throw Error('external_attempt_active');
      const job:ExternalJobRecord={id:request.requestId,teamId:this.#team,runId:input.runId,taskId:input.taskId,attemptId:input.attemptId,capability:{...c},request,deadline:input.deadline,createdAt:now,updatedAt:now,state:'queued',submitted:false,jobId:null,cancelRequested:false,cancelSent:false,cancellationId:randomUUID(),snapshot:null,error:null,failures:0,nextPollAt:now};
      this.#db.prepare('INSERT INTO external_jobs(team_id,id,task_id,attempt_id,record) VALUES(?,?,?,?,?)').run(this.#team,job.id,job.taskId,job.attemptId,JSON.stringify(job));this.#event(job,'created',now);return job;
    });
  }
  cancel(id:string,now=Date.now()){
    return this.#transaction(()=>{const job=this.get(id);if(terminal.has(job.state)||job.cancelRequested)return job;job.cancelRequested=true;job.updatedAt=now;job.nextPollAt=now;
      if(!job.submitted)job.state='cancelled';else job.state='cancelling';
      this.#save(job);this.#event(job,'cancel_requested',now);return job;});
  }
  due(now=Date.now(),limit=20):ExternalJobRecord[]{
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('external_query_invalid');
    return this.#db.prepare("SELECT record FROM external_jobs WHERE team_id=? AND lease_until<=? AND json_extract(record,'$.state') NOT IN ('succeeded','failed','cancelled') AND (json_extract(record,'$.nextPollAt')<=? OR (json_extract(record,'$.cancelRequested')=0 AND json_extract(record,'$.deadline')<=?)) ORDER BY json_extract(record,'$.nextPollAt'),id LIMIT ?").all(this.#team,now,now,now,limit).map(row=>JSON.parse(String(row.record)));
  }
  claim(id:string,now=Date.now()):ExternalJobClaim|null {
    return this.#transaction(()=>{
      const row=this.#row(id);if(!row)throw Error('external_job_not_found');const job:ExternalJobRecord=JSON.parse(String(row.record));
      if(terminal.has(job.state)||Number(row.lease_until)>now)return null;
      if(!job.cancelRequested&&job.deadline<=now){job.cancelRequested=true;job.nextPollAt=now;job.updatedAt=now;this.#event(job,'deadline_cancel_requested',now);}
      if(job.cancelRequested&&!job.submitted){job.state='cancelled';this.#save(job);this.#event(job,'cancelled_before_submit',now);return null;}
      if(job.nextPollAt>now)return null;
      const operation=!job.submitted?'submit':!job.jobId?'lookup':job.cancelRequested&&!job.cancelSent?'cancel':'poll';
      const token=randomUUID();job.updatedAt=now;
      if(operation==='submit'){job.submitted=true;job.state='unknown';this.#event(job,'submission_started',now);}
      this.#save(job);this.#db.prepare('UPDATE external_jobs SET lease_token=?,lease_until=? WHERE team_id=? AND id=?').run(token,now+45000,this.#team,id);
      return {job,token,operation};
    });
  }
  finish(claim:ExternalJobClaim,result:ExternalJobSnapshot|null,error:string|null,now=Date.now()):boolean {
    // Validate at the persistence boundary even if an alternate adapter supplied the result.
    let snapshot:ExternalJobSnapshot|null=null;
    if(result){try{snapshot=parseExternalJobSnapshot(result,claim.job.request.requestId,claim.job.jobId??undefined);}catch{error='external_response_invalid';}}
    if(error!==null&&!/^(external_(?:unavailable|request_timeout|response_invalid|response_limit|redirect_refused|http_error|credential_unavailable|credential_rejected|endpoint_unavailable)|remote_job_not_found)$/.test(error))error='external_unavailable';
    return this.#transaction(()=>{
      const row=this.#row(claim.job.id);if(!row||row.lease_token!==claim.token||Number(row.lease_until)<=now)return false;
      const job:ExternalJobRecord=JSON.parse(String(row.record));const previous=JSON.stringify([job.state,job.error,job.jobId]);
      job.updatedAt=now;
      if(snapshot&&!error){job.jobId=snapshot.jobId;job.snapshot=snapshot;job.observedAt=now;job.error=null;job.failures=0;
        if(claim.operation==='cancel')job.cancelSent=true;
        job.state=terminal.has(snapshot.state)?snapshot.state:job.cancelRequested?'cancelling':snapshot.state;
        job.nextPollAt=now+5000;
      }else{
        job.error=error??'remote_job_not_found';job.failures=Math.min(job.failures+1,10);
        if(now>=job.deadline&&(job.failures>=5||(!job.jobId&&error===null))){job.state=!job.jobId&&error===null&&job.cancelRequested?'cancelled':'failed';job.nextPollAt=now;}
        else{job.state=job.cancelRequested?'cancelling':'unknown';job.nextPollAt=now+Math.min(60000,5000*2**(job.failures-1));}
      }
      if(!job.cancelRequested&&job.deadline<=now&&!terminal.has(job.state)){job.cancelRequested=true;job.state='cancelling';this.#event(job,'deadline_cancel_requested',now);}
      // Cancellation may have arrived while submit/poll was in flight. Dispatch it promptly.
      if(job.cancelRequested&&job.jobId&&!job.cancelSent&&claim.operation!=='cancel'&&!terminal.has(job.state))job.nextPollAt=now;
      this.#save(job);this.#db.prepare('UPDATE external_jobs SET lease_token=NULL,lease_until=0 WHERE team_id=? AND id=?').run(this.#team,job.id);
      if(previous!==JSON.stringify([job.state,job.error,job.jobId]))this.#event(job,error?'observation_failed':snapshot?'observed':'not_found',now);
      return true;
    });
  }
}
