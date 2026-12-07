import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {isPlainAgentMessage,sequenceRanges} from '@agent-console/contracts';
import type {EventHistorySummary} from '@agent-console/contracts';

export function eventDigest(value:unknown):string {
  const normalize=(v:any):any=>Array.isArray(v)?v.map(normalize):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,normalize(v[k])])):v;
  return createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
}
export class EventHistory {
  readonly db:DatabaseSync;
  constructor(db:DatabaseSync){this.db=db;db.exec(`
    CREATE TABLE IF NOT EXISTS event_retention_policies(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,days INTEGER NOT NULL,expires_at INTEGER NOT NULL,started_at INTEGER NOT NULL,scanned_through_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS event_body_expirations(task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,seq INTEGER NOT NULL,event_type TEXT NOT NULL,digest TEXT NOT NULL,expired_at INTEGER NOT NULL,PRIMARY KEY(attempt_id,seq));
  `);}
  summary(taskId:string,attemptId:string):EventHistorySummary {
    const row=this.db.prepare(`SELECT count(*) n,count(x.seq) expired FROM demo_events e LEFT JOIN event_body_expirations x ON x.task_id=e.task_id AND x.attempt_id=e.attempt_id AND x.seq=e.seq WHERE e.task_id=? AND e.attempt_id=?`).get(taskId,attemptId)!;
    const receivedCount=Number(row.n),expiredCount=Number(row.expired),availableCount=receivedCount-expiredCount;
    const policy=this.db.prepare('SELECT expires_at FROM event_retention_policies WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    return {availability:expiredCount===0?'retained':availableCount===0?'expired':'partially_expired',receivedCount,availableCount,expiredCount,expiresAt:policy?Number(policy.expires_at):null};
  }
  page(taskId:string,attemptId:string,after=0,limit=64){
    if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>10000)throw Error('invalid_event_query');
    const rows=this.db.prepare(`SELECT e.seq,e.record,x.seq expired FROM demo_events e LEFT JOIN event_body_expirations x ON x.task_id=e.task_id AND x.attempt_id=e.attempt_id AND x.seq=e.seq WHERE e.task_id=? AND e.attempt_id=? AND e.seq>? ORDER BY e.seq LIMIT ?`).all(taskId,attemptId,after,limit);
    return {events:rows.filter(row=>row.expired===null).map(row=>JSON.parse(String(row.record))),expiredRanges:sequenceRanges(rows.filter(row=>row.expired!==null).map(row=>Number(row.seq))),nextSeq:rows.length?Number(rows.at(-1)!.seq):after,eventHistory:this.summary(taskId,attemptId)};
  }
  *newestFirst(taskId:string,attemptId:string) {
    const rows=this.db.prepare('SELECT seq,record FROM demo_events WHERE task_id=? AND attempt_id=? ORDER BY seq DESC');
    for (const row of rows.iterate(taskId,attemptId)) {
      // expireBody retains the sequence number and replaces only its body with JSON null.
      const event=JSON.parse(String(row.record)) as (Record<string,unknown> & {seq:number}) | null;
      yield {seq:Number(row.seq),event};
    }
  }
  /** The containing ingest transaction also commits the original receipt and Gap revision. */
  receive(taskId:string,attemptId:string,event:Record<string,any>):void {
    if(!this.db.isTransaction)throw Error('event_history_transaction_required');
    const old=this.db.prepare('SELECT record FROM demo_events WHERE task_id=? AND attempt_id=? AND seq=?').get(taskId,attemptId,event.seq);
    if(old){
      const expired=this.db.prepare('SELECT digest FROM event_body_expirations WHERE task_id=? AND attempt_id=? AND seq=?').get(taskId,attemptId,event.seq);
      if((expired?String(expired.digest):eventDigest(JSON.parse(String(old.record))))!==eventDigest(event))throw Error('event_conflict');
      return;
    }
    this.db.prepare('INSERT INTO demo_events(task_id,attempt_id,seq,record) VALUES(?,?,?,?)').run(taskId,attemptId,event.seq,JSON.stringify(event));
    const policy=this.db.prepare('SELECT expires_at FROM event_retention_policies WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    if(policy)this.expireBody(taskId,attemptId,event,Number(policy.expires_at));
  }
  expireBody(taskId:string,attemptId:string,event:Record<string,any>,expiredAt:number):boolean {
    if(!this.db.isTransaction)throw Error('event_history_transaction_required');
    const {seq,...body}=event;if(!isPlainAgentMessage(body))return false;
    this.db.prepare('INSERT OR IGNORE INTO event_body_expirations VALUES(?,?,?,?,?,?)').run(taskId,attemptId,seq,'agent.message',eventDigest(event),expiredAt);
    this.db.prepare("UPDATE demo_events SET record='null' WHERE task_id=? AND attempt_id=? AND seq=?").run(taskId,attemptId,seq);return true;
  }
}
