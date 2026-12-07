import type {DemoStore} from './demo-store.ts';
import {retentionRunDeadline} from './retention-eligibility.ts';
import {beginDomainTransaction} from './transaction.ts';

export interface ArtifactRetentionPolicy {days:number}
export function parseArtifactRetention(value:unknown):ArtifactRetentionPolicy|null {
  if(value===undefined||value===null)return null;
  if(typeof value!=='object'||Array.isArray(value)||Object.keys(value).join()!=='days')throw Error('invalid_artifact_retention');
  const days=(value as ArtifactRetentionPolicy).days;
  if(!Number.isSafeInteger(days)||days<1||days>36500)throw Error('invalid_artifact_retention');
  return {days};
}

export class ArtifactRetention {
  private readonly store:DemoStore;
  private nextCheck=0;
  constructor(store:DemoStore){this.store=store;}
  /** No payloads in the plan. Maintenance never operates on source worktrees or event rows. */
  plan(policy:ArtifactRetentionPolicy,now=Date.now()) {
    parseArtifactRetention(policy);
    const store=this.store;
    if(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_controls'").get()&&store.db.prepare("SELECT 1 FROM orchestration_controls WHERE state='pending' LIMIT 1").get())return null;
    for(const row of store.db.prepare('SELECT c.collection_id,c.record FROM artifact_collections c LEFT JOIN artifact_expirations e USING(collection_id) WHERE e.collection_id IS NULL ORDER BY c.rowid').iterate()){
      const stored=JSON.parse(String(row.record)),expiresAt=retentionRunDeadline(store,stored.runId,policy.days,now);
      if(expiresAt===null||stored.deadline>now)continue;
      const run=store.findRun(stored.runId),task=run?.tasks.find(t=>t.id===stored.taskId);
      if(!task)continue;
      const bound=task.artifactCollectionId===row.collection_id&&(task.external?.attemptId??task.command?.command?.scope?.attemptId)===stored.attemptId||
        !!store.db.prepare("SELECT 1 FROM demo_attempts WHERE run_id=? AND task_id=? AND attempt_id=? AND json_extract(record,'$.artifactCollectionId')=?").get(stored.runId,stored.taskId,stored.attemptId,row.collection_id!);
      if(!bound)continue;
      return {collectionId:String(row.collection_id),runId:stored.runId as string,expiresAt,policyDays:policy.days};
    }
    return null;
  }
  tick(policy:ArtifactRetentionPolicy|null,assertLease:()=>void,now=Date.now()):void {
    if(now<this.nextCheck)return;
    this.nextCheck=now+60000;
    const store=this.store;assertLease();
    const tx=beginDomainTransaction(store.db);
    try{
      if(policy){const next=this.plan(policy,now);if(next)store.artifacts.expire(next.collectionId,next.expiresAt,next.policyDays,now);}
      assertLease();tx.commit();
    }catch(error){tx.rollback();throw error;}
    // An already committed intent remains effective even when future automatic expiry is disabled.
    store.artifacts.cleanupExpired(assertLease,now);
  }
}
