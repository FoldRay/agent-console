import {parseExecutionHistoryStatus} from '@agent-console/contracts';
import type {ExecutionHistoryRelease} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
import type {NodeHistoryRelease} from './node-history-store.ts';
import {parseArtifactRetention} from './artifact-retention.ts';
import type {ArtifactRetentionPolicy} from './artifact-retention.ts';
import {retentionRunDeadline} from './retention-eligibility.ts';
import {beginDomainTransaction} from './transaction.ts';
export function parseNodeHistoryRetention(value:unknown):ArtifactRetentionPolicy|null {try{return parseArtifactRetention(value);}catch{throw Error('invalid_node_history_retention');}}
export class NodeHistoryRetention {
 private store:DemoStore;private nextCheck=0;
 constructor(store:DemoStore){this.store=store;}
 private eligible(runId:string,taskId:string,attemptId:string,days:number,now:number){
  const store=this.store,run=store.findRun(runId),task=run?.tasks.find(t=>t.id===taskId);
  if(!run||!task||task.node.api||!task.executionTarget||retentionRunDeadline(store,runId,days,now)===null)return null;
  const attempt=store.attempt(taskId,attemptId),scope=attempt.command?.command?.scope;if(!scope)return null;
  if(store.db.prepare("SELECT 1 FROM observation_rechecks WHERE task_id=? AND attempt_id=? AND json_extract(record,'$.state') IN ('queued','collecting') LIMIT 1").get(taskId,attemptId))return null;
  if(attempt.command.execution?.outputs!==undefined){
   if(!attempt.artifactCollectionId)return null;
   const archive=store.artifacts.get(attempt.artifactCollectionId),view=store.artifacts.view(attempt.artifactCollectionId);
   if(archive.deviceId!==task.executionTarget.deviceId||archive.deadline>now||!view.complete||view.files.some(f=>f.accessState==='missing'))return null;
  }
  const events=store.observationReceipt(taskId,attemptId),evidence=store.executionEvidence.get(taskId,attemptId),gaps=store.sourceGapReports.get(taskId,attemptId),seal=store.seals.get(taskId,attemptId)?.seal,manifest=evidence?.source.manifest;
  if(!seal||!evidence||!manifest||evidence.source.state!=='complete'||evidence.error||evidence.pendingAck||!evidence.approvalPageSeen||evidence.controlThrough!==manifest.finalSeq||evidence.approvalThrough!==manifest.approvals.finalSeq||manifest.sealId!==seal.sealId||events.receivedThroughSeq!==seal.finalSeq||events.sourceThroughSeq!==seal.finalSeq||!gaps||gaps.error||gaps.pendingAck||gaps.cursor!==gaps.lastSeq)return null;
  const receipt:ExecutionHistoryRelease={protocolVersion:1,scope,sealId:seal.sealId,evidenceId:manifest.evidenceId,finalSeq:seal.finalSeq,approvalThroughSeq:manifest.approvals.finalSeq,gapThroughSeq:gaps.lastSeq};
  return {run,task,receipt};
 }
 async tick(policy:ArtifactRetentionPolicy|null,assertLease:()=>void,release:(run:DemoRun,task:DemoTask,receipt:ExecutionHistoryRelease)=>Promise<unknown>,now=Date.now()) {
  if(now<this.nextCheck)return;this.nextCheck=now+60000;assertLease();const store=this.store,tx=beginDomainTransaction(store.db);
  let selected:ReturnType<NodeHistoryRetention['eligible']>=null,r:NodeHistoryRelease|null=null;
  try{
   if(policy){
    parseNodeHistoryRetention(policy);
    for(const row of store.db.prepare('SELECT a.run_id,a.task_id,a.attempt_id FROM demo_attempts a LEFT JOIN node_history_releases r USING(attempt_id) WHERE r.attempt_id IS NULL ORDER BY a.rowid').iterate()){
     const candidate=this.eligible(String(row.run_id),String(row.task_id),String(row.attempt_id),policy.days,now);if(!candidate)continue;
     store.nodeHistory.save({runId:String(row.run_id),taskId:String(row.task_id),attemptId:String(row.attempt_id),policyDays:policy.days,receipt:candidate.receipt,requestedAt:now,nextRetryAt:now,attempts:0,node:null,error:null});break;
    }
   }
   for(const row of store.db.prepare("SELECT record FROM node_history_releases WHERE coalesce(json_extract(record,'$.node.state'),'pending')<>'released' AND json_extract(record,'$.nextRetryAt')<=? ORDER BY json_extract(record,'$.nextRetryAt'),json_extract(record,'$.attempts'),attempt_id").iterate(now)){
    const prior=JSON.parse(String(row.record)) as NodeHistoryRelease;selected=this.eligible(prior.runId,prior.taskId,prior.attemptId,prior.policyDays,now);if(selected){r=prior;break;}
   }
   if(selected&&r){r.nextRetryAt=now+60000;r.attempts++;store.nodeHistory.save(r);}assertLease();tx.commit();
  }catch(error){tx.rollback();throw error;}
  if(!selected||!r)return;
  try{
   assertLease();const result=await release(selected.run,selected.task,r.receipt);assertLease();
   const node=parseExecutionHistoryStatus(result,r.receipt.scope);
   if(r.node&&(r.node.requestedAt!==node.requestedAt||r.node.state==='released'&&JSON.stringify(r.node)!==JSON.stringify(node)))throw Error('history_release_conflict');
   r.node=node;r.error=null;store.nodeHistory.save(r);
  }catch(error){assertLease();r.error=error instanceof Error&&/^[a-z_]{1,80}$/.test(error.message)?error.message:'history_release_failed';store.nodeHistory.save(r);}
 }
}
