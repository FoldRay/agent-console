import {beginDomainTransaction} from './transaction.ts';
import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';

export const observationErrors=new Set(['event_gap','observation_gap','seal_conflict','event_conflict','event_scope_mismatch','invalid_event_page','observation_failure']);
import type {ObservationIncident} from '@agent-console/contracts';
/** Records an observed collection fault; resolution is not a stream seal or audit completeness. */
export class ObservationIncidents {
  private db:DatabaseSync;
  private changed:((taskId:string,attemptId:string)=>void)|undefined;
  constructor(db:DatabaseSync,changed?:((taskId:string,attemptId:string)=>void)){
    this.changed=changed;
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS observation_incidents(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observation_incident_history(attempt_id TEXT NOT NULL,revision INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(attempt_id,revision));`);
  }
  get(taskId:string,attemptId:string):ObservationIncident|null {
    const row=this.db.prepare('SELECT record FROM observation_incidents WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    return row?JSON.parse(String(row.record)):null;
  }
  summary(runId:string){
    const row=this.db.prepare(`SELECT count(*) affectedAttempts, coalesce(sum(json_extract(i.record,'$.state')='open'),0) openIncidents
      FROM observation_incidents i JOIN demo_attempts a ON a.attempt_id=i.attempt_id AND a.task_id=i.task_id WHERE a.run_id=?`).get(runId)!;
    return {affectedAttempts:Number(row.affectedAttempts),openIncidents:Number(row.openIncidents)};
  }
  private save(taskId:string,value:ObservationIncident){
    const transaction=beginDomainTransaction(this.db);try{
    this.db.prepare('INSERT INTO observation_incidents VALUES(?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET record=excluded.record').run(taskId,value.attemptId,JSON.stringify(value));
    this.db.prepare('INSERT INTO observation_incident_history VALUES(?,?,?) ON CONFLICT(attempt_id,revision) DO UPDATE SET record=excluded.record').run(value.attemptId,value.revision,JSON.stringify(value));
    this.changed?.(taskId,value.attemptId);transaction.commit();}catch(error){transaction.rollback();throw error;}
  }
  record(taskId:string,attemptId:string,reason:string,afterSeq:number,through:number|null,now=Date.now()){
    if(!observationErrors.has(reason)||!Number.isSafeInteger(afterSeq)||afterSeq<0||through!==null&&(!Number.isSafeInteger(through)||through<=afterSeq))throw Error('invalid_observation_incident');
    const binding=this.db.prepare('SELECT task_id FROM demo_attempts WHERE attempt_id=?').get(attemptId);
    if(binding?.task_id!==taskId)throw Error('observation_scope_mismatch');
    const old=this.get(taskId,attemptId),at=new Date(now).toISOString(),same=old?.state==='open';
    const value:ObservationIncident={id:old?.id??randomUUID(),attemptId,revision:(old?.revision??0)+(same?0:1),state:'open',reason:same&&(['seal_conflict','event_conflict','event_scope_mismatch'].includes(old.reason)||old.reason==='observation_failure'&&!['seal_conflict','event_conflict','event_scope_mismatch'].includes(reason))?old.reason:reason,firstDetectedAt:same?old.firstDetectedAt:at,lastDetectedAt:at,resolvedAt:null,
      failedReads:(same?old.failedReads:0)+1,afterSeq:same?old.afterSeq:afterSeq,lastContiguousSeq:afterSeq,
      verifyThroughSeq:same?(old.verifyThroughSeq===null&&through===null?null:Math.max(old.verifyThroughSeq??0,through??0)):through};
    this.save(taskId,value);return value;
  }
  reconcile(taskId:string,attemptId:string,cursor:number,sourceHealthy:boolean,now=Date.now()){
    const value=this.get(taskId,attemptId);
    if(!value||value.state!=='open'||!sourceHealthy||cursor<value.lastContiguousSeq||(value.verifyThroughSeq===null?cursor===value.lastContiguousSeq:cursor<value.verifyThroughSeq))return;
    // Conflict or wrong binding cannot be repaired merely by obtaining another page.
    if(value.reason==='seal_conflict'||value.reason==='event_conflict'||value.reason==='event_scope_mismatch'||value.reason==='observation_failure')return;
    this.save(taskId,{...value,state:'resolved',revision:value.revision+1,resolvedAt:new Date(now).toISOString()});
  }
}
