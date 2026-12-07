import type {ArtifactCollection} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
import {parseArtifactRetention} from './artifact-retention.ts';
import type {ArtifactRetentionPolicy} from './artifact-retention.ts';
import {retentionRunDeadline} from './retention-eligibility.ts';
import {beginDomainTransaction} from './transaction.ts';
export function parseNodeArtifactRetention(value:unknown):ArtifactRetentionPolicy|null {
  try{return parseArtifactRetention(value);}catch{throw Error('invalid_node_artifact_retention');}
}
export class NodeArtifactRetention {
  private readonly store:DemoStore;
  private nextCheck=0;
  constructor(store:DemoStore){this.store=store;}
  private eligible(id:string,days:number,now:number) {
    const store=this.store,stored=store.artifacts.get(id),run=store.findRun(stored.runId),task=run?.tasks.find(t=>t.id===stored.taskId);
    if(!run||!task||task.node.api||!task.executionTarget||stored.deviceId!==task.executionTarget.deviceId||stored.deadline>now)return null;
    const expiresAt=retentionRunDeadline(store,run.id,days,now);if(expiresAt===null)return null;
    const bound=task.artifactCollectionId===id&&task.command?.command?.scope?.attemptId===stored.attemptId||
      !!store.db.prepare("SELECT 1 FROM demo_attempts WHERE run_id=? AND task_id=? AND attempt_id=? AND json_extract(record,'$.artifactCollectionId')=?").get(run.id,task.id,stored.attemptId,id);
    const view=store.artifacts.view(id);
    if(!bound||!view.complete||view.files.some(f=>f.accessState==='missing'))return null;
    return {run,task,manifest:stored.manifest,expiresAt};
  }
  async tick(policy:ArtifactRetentionPolicy|null,assertLease:()=>void,release:(run:DemoRun,task:DemoTask,manifest:ArtifactCollection)=>Promise<unknown>,now=Date.now()) {
    if(now<this.nextCheck)return;this.nextCheck=now+60000;assertLease();
    const db=this.store.db,tx=beginDomainTransaction(db);
    let selected:ReturnType<NodeArtifactRetention['eligible']>=null;
    try {
      if(policy){
        parseNodeArtifactRetention(policy);
        for(const row of db.prepare('SELECT c.collection_id FROM artifact_collections c LEFT JOIN artifact_node_releases r USING(collection_id) WHERE r.collection_id IS NULL ORDER BY c.rowid').iterate()){
          const candidate=this.eligible(String(row.collection_id),policy.days,now);if(!candidate)continue;
          db.prepare("INSERT INTO artifact_node_releases VALUES(?,?,'pending',?,0,?,NULL,NULL)").run(candidate.manifest.collectionId,policy.days,now,now);break;
        }
      }
      for(const row of db.prepare("SELECT collection_id,policy_days FROM artifact_node_releases WHERE state='pending' AND next_retry_at<=? ORDER BY next_retry_at,attempts,collection_id").iterate(now)){
        selected=this.eligible(String(row.collection_id),Number(row.policy_days),now);if(selected)break;
      }
      if(selected)db.prepare('UPDATE artifact_node_releases SET attempts=attempts+1,next_retry_at=? WHERE collection_id=?').run(now+60000,selected.manifest.collectionId);
      assertLease();tx.commit();
    }catch(error){tx.rollback();throw error;}
    if(!selected)return;
    const {run,task,manifest}=selected;
    try {
      assertLease();const result=await release(run,task,manifest);assertLease();
      if(!result||typeof result!=='object'||Object.keys(result).sort().join()!=='collectionId,state'||(result as {collectionId:unknown}).collectionId!==manifest.collectionId||(result as {state:unknown}).state!=='released')throw Error('artifact_release_unconfirmed');
      db.prepare("UPDATE artifact_node_releases SET state='released',released_at=?,last_error=NULL WHERE collection_id=?").run(now,manifest.collectionId);
    }catch(error){
      assertLease();
      const code=error instanceof Error&&/^[a-z_]{1,80}$/.test(error.message)?error.message:'artifact_release_failed';
      db.prepare('UPDATE artifact_node_releases SET last_error=? WHERE collection_id=?').run(code,manifest.collectionId);
    }
  }
}
