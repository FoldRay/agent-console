import type {DatabaseSync} from 'node:sqlite';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
import type {DemoCall} from '@agent-console/contracts';
import {beginDomainTransaction} from './transaction.ts';

type Candidate={runId:string;taskId:string;attemptId:string};
/** Receipt delivery has its own retry state so a lost final ACK cannot disappear with the last hole. */
export class LateObservationTransfers {
  private db:DatabaseSync;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS observation_late_transfers(
      attempt_id TEXT PRIMARY KEY,next_poll_at INTEGER NOT NULL,pending_ack INTEGER NOT NULL,last_error TEXT)`);
  }
  claim(now=Date.now()):Candidate[]{
    const tx=beginDomainTransaction(this.db);
    try{
      const rows=this.db.prepare(`SELECT a.run_id,a.task_id,a.attempt_id FROM demo_attempts a
        JOIN observation_ranges r ON r.attempt_id=a.attempt_id AND r.task_id=a.task_id
        LEFT JOIN observation_late_transfers t ON t.attempt_id=a.attempt_id
        WHERE json_extract(a.record,'$.state') IN ('succeeded','failed','cancelled','skipped')
        AND (r.source_through_seq>json_extract(a.record,'$.cursor') OR t.pending_ack=1)
        AND coalesce(t.last_error,'')<>'observation_conflict' AND coalesce(t.next_poll_at,0)<=?
        ORDER BY coalesce(t.next_poll_at,0),a.attempt_id LIMIT 4`).all(now);
      for(const row of rows)this.db.prepare(`INSERT INTO observation_late_transfers VALUES(?,?,1,NULL)
        ON CONFLICT(attempt_id) DO UPDATE SET next_poll_at=excluded.next_poll_at,pending_ack=1`).run(row.attempt_id!,now+30000);
      tx.commit();return rows.map(row=>({runId:String(row.run_id),taskId:String(row.task_id),attemptId:String(row.attempt_id)}));
    }catch(error){tx.rollback();throw error;}
  }
  finish(attemptId:string,error:'source_unavailable'|'observation_conflict'|null):void {
    this.db.prepare('UPDATE observation_late_transfers SET pending_ack=?,last_error=? WHERE attempt_id=?').run(error?1:0,error,attemptId);
  }
}

/** Bounded read/ACK work only. Business execution and source repair policies remain untouched. */
export async function transferLateObservations(store:DemoStore,connection:(run:DemoRun,task:DemoTask)=>{online():boolean;call(call:DemoCall):Promise<any>},now=Date.now()):Promise<void>{
  for(const item of store.lateObservations.claim(now)){
    try{
      const run=store.get(item.runId),task=run.tasks.find(task=>task.id===item.taskId);
      if(!task)throw Error('source_unavailable');
      const rpc=connection(run,task);if(!rpc.online())throw Error('source_unavailable');
      const page=await rpc.call({operation:'task.events.window',payload:{taskId:task.id,attemptId:item.attemptId,limit:64}});
      const receipt=store.ingestArchivedWindow(run,task.id,item.attemptId,page);
      await rpc.call({operation:'task.events.ack',payload:{taskId:task.id,attemptId:item.attemptId,receipt}});
      store.lateObservations.finish(item.attemptId,null);
    }catch(error){
      // Preserve lease failures as failures; a stale worker must never write a retry result.
      if(error instanceof Error&&error.message==='worker_lease_lost')throw error;
      const conflict=error instanceof Error&&['seal_conflict','event_conflict','event_scope_mismatch'].includes(error.message);
      store.lateObservations.finish(item.attemptId,conflict?'observation_conflict':'source_unavailable');
    }
  }
}
