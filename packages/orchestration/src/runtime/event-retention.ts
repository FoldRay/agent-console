import type {DemoStore} from './demo-store.ts';
import {parseArtifactRetention} from './artifact-retention.ts';
import type {ArtifactRetentionPolicy} from './artifact-retention.ts';
import {retentionRunDeadline} from './retention-eligibility.ts';
import {beginDomainTransaction} from './transaction.ts';
export type EventRetentionPolicy=ArtifactRetentionPolicy;
export function parseEventRetention(value:unknown):EventRetentionPolicy|null {
  try{return parseArtifactRetention(value);}catch{throw Error('invalid_event_retention');}
}
export class EventRetention {
  private readonly store:DemoStore;
  private nextCheck=0;
  constructor(store:DemoStore){this.store=store;}
  tick(policy:EventRetentionPolicy|null,assertLease:()=>void,now=Date.now()):void {
    if(now<this.nextCheck)return;this.nextCheck=now+60000;assertLease();
    const store=this.store,db=store.db,tx=beginDomainTransaction(db);
    try{
      let selected=db.prepare(`SELECT p.task_id,p.attempt_id,p.expires_at FROM event_retention_policies p WHERE EXISTS(SELECT 1 FROM demo_events e WHERE e.task_id=p.task_id AND e.attempt_id=p.attempt_id AND e.seq>p.scanned_through_seq) ORDER BY p.started_at,p.attempt_id LIMIT 1`).get();
      if(!selected&&policy){
        for(const row of db.prepare(`SELECT a.run_id,a.task_id,a.attempt_id FROM demo_attempts a LEFT JOIN event_retention_policies p USING(attempt_id) WHERE p.attempt_id IS NULL AND EXISTS(SELECT 1 FROM demo_events e WHERE e.task_id=a.task_id AND e.attempt_id=a.attempt_id) ORDER BY a.rowid`).iterate()){
          const expiresAt=retentionRunDeadline(store,String(row.run_id),policy.days,now);if(expiresAt===null)continue;
          db.prepare('INSERT INTO event_retention_policies VALUES(?,?,?,?,?,0)').run(row.task_id!,row.attempt_id!,policy.days,expiresAt,now);
          selected={task_id:row.task_id!,attempt_id:row.attempt_id!,expires_at:expiresAt};break;
        }
      }
      if(selected){
        const taskId=String(selected.task_id),attemptId=String(selected.attempt_id),p=db.prepare('SELECT scanned_through_seq FROM event_retention_policies WHERE attempt_id=?').get(attemptId)!;
        const rows=db.prepare('SELECT seq,record FROM demo_events WHERE task_id=? AND attempt_id=? AND seq>? ORDER BY seq LIMIT 64').all(taskId,attemptId,p.scanned_through_seq!);
        for(const row of rows){const event=JSON.parse(String(row.record));if(event)store.eventHistory.expireBody(taskId,attemptId,event,Number(selected.expires_at));}
        if(rows.length)db.prepare('UPDATE event_retention_policies SET scanned_through_seq=? WHERE attempt_id=?').run(rows.at(-1)!.seq!,attemptId);
      }
      assertLease();tx.commit();
    }catch(error){tx.rollback();throw error;}
  }
}
