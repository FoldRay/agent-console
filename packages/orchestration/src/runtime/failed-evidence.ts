import type {FailedEvidenceReview} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
const delays=[1000,5000,15000,30000,60000,120000] as const;
/** Re-read existing sources under a persisted budget. This is never a claim of verified business evidence. */
export function reviewFailedEvidence(store:DemoStore,run:DemoRun,task:DemoTask,completedRead=false,now=Date.now()):void {
 const attemptId=task.command?.command?.scope?.attemptId;
 if(!attemptId||task.evidenceClosure||['succeeded','failed','cancelled','skipped'].includes(task.state))return;
 const receipt=store.seals.get(task.id,attemptId),incident=store.observation.get(task.id,attemptId);
 if(receipt?.seal.protocolVersion!==2||incident?.state!=='open'||!['event_gap','observation_gap','observation_failure'].includes(incident.reason))return;
 const prior=task.evidenceReview;
 if(prior&&(prior.attemptId!==attemptId||prior.sealId!==receipt.seal.sealId))throw Error('evidence_review_conflict');
 if(prior?.phase==='exhausted')return;
 const review:FailedEvidenceReview=prior?structuredClone(prior):{policyVersion:1,attemptId,sealId:receipt.seal.sealId,startedAt:now,deadline:now+600000,nextRetryAt:now,phase:'pending',checks:[]};
 if(now>=review.deadline)review.phase='exhausted';
 else if(completedRead&&now>=review.nextRetryAt){
  review.checks.push({at:now,sourceRevision:store.sources.get(task.id,attemptId)?.revision??null,eventCount:store.eventSummary(task.id,attemptId).eventCount,receivedThroughSeq:task.cursor,mappedSealVerified:!!receipt.verifiedAt,criticalEvidence:'unknown'});
  review.nextRetryAt=now+delays[Math.min(review.checks.length-1,delays.length-1)]!;
  if(review.checks.length>=delays.length)review.phase='exhausted';
 }
 if(JSON.stringify(review)===JSON.stringify(prior))return;
 const auditLength=run.audit.length,updatedAt=run.updatedAt;task.evidenceReview=review;
 try{store.save(run,review.phase==='exhausted'?'evidence.review_exhausted':'evidence.review_pending');}
 catch(error){if(prior===undefined)delete task.evidenceReview;else task.evidenceReview=prior;run.audit.splice(auditLength);run.updatedAt=updatedAt;throw error;}
}
