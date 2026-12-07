import {parseArtifactOutputs,ArtifactError} from '@agent-console/contracts';
import type {DemoCall} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
/** References are platform metadata, never readable paths in a downstream worktree. */
export function archivedFileContext(store:DemoStore,task:DemoTask){
 if(!task.artifactCollectionId)return [];
 return store.artifacts.view(task.artifactCollectionId).files.filter(file=>file.accessState==='available').map(file=>({
  collectionId:task.artifactCollectionId,candidateId:file.candidateId,path:file.path,bytes:file.bytes,sha256:file.sha256,
 }));
}
export function archivedSummary(store:DemoStore,task:DemoTask){
 const view=store.artifacts.view(task.artifactCollectionId!);
 const summary=view.files.find(file=>file.path==='result.md'&&file.state==='available');
 if(!summary)throw new Error('required_result_missing_or_invalid');
 const bytes=store.artifacts.read(view.collectionId,summary.candidateId);
 let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new Error('required_result_missing_or_invalid');}
 return {name:'result.md',text:text.slice(0,262144),bytes:bytes.length,...(text.length>262144?{truncated:true}:{})};
}
function assertEvidenceClosure(store:DemoStore,task:DemoTask):void {
 if(!task.evidenceClosure)return;
 const closure=task.evidenceClosure,source=store.sources.get(task.id,closure.attemptId)?.source;
 if(closure.attemptId!==task.command?.command?.scope?.attemptId)throw Error('evidence_closure_unconfirmed');
 if(closure.basis==='failure_seal'){
  const seal=store.seals.get(task.id,closure.attemptId)?.seal;
  if(seal?.protocolVersion!==2||seal.sealId!==closure.sealId||seal.stoppedAt!==closure.stoppedAt||task.evidenceReview?.phase!=='exhausted'||task.evidenceReview.sealId!==seal.sealId||task.evidenceReview.attemptId!==closure.attemptId)throw Error('evidence_closure_unconfirmed');
 }else if(source?.stop?.stopId!==closure.stopId||source.stop.receipt?.stoppedAt!==closure.stoppedAt)throw Error('evidence_closure_unconfirmed');
}
export function reconcileArchivedTask(store:DemoStore,run:DemoRun,task:DemoTask,now=Date.now()):boolean {
 if(task.node.api||task.state!=='archiving'||!task.archiveDeadline)return false;
 assertEvidenceClosure(store,task);
 if(!task.evidenceClosure&&task.command?.command?.scope?.attemptId&&store.observation.get(task.id,task.command.command.scope.attemptId)?.state==='open'&&store.executionEvidence.assess(task.id,task.command.command.scope.attemptId,now)?.state!=='verified')return false;
 const expired=Date.parse(task.archiveDeadline)<=now;
 const view=task.artifactCollectionId?store.artifacts.view(task.artifactCollectionId):null;
 if(!run.cancelRequested&&!expired&&!view?.complete)return false;
 if(task.evidenceClosure){task.state='failed';task.error='evidence_unavailable';}
 else if(run.cancelRequested){task.state='cancelled';task.error=null;}
 else if(view?.requiredComplete){
  try{task.artifact=archivedSummary(store,task);task.state='succeeded';task.error=null;}
  catch{task.state='failed';task.error='required_result_missing_or_invalid';}
 }else{task.state='failed';task.error=view?.issues.some(issue=>issue.required)?'required_output_missing_or_invalid':'artifact_archive_deadline';}
 store.save(run,`task.${task.state}`);return true;
}
/** Advance at most one whole-file upload per scheduler pass. Never stores upload permits in Run state. */
export async function archiveTaskOutputs(store:DemoStore,run:DemoRun,task:DemoTask,rpc:{call:(call:DemoCall)=>Promise<any>},teamId:string){
 assertEvidenceClosure(store,task);
 task.state='archiving';task.archiveDeadline??=new Date(Date.now()+15*60_000).toISOString();store.save(run);
 if(reconcileArchivedTask(store,run,task))return;
 const attemptId=task.command.command.scope.attemptId;
 if(!task.artifactCollectionId){
  const manifest=await rpc.call({operation:'artifacts.collect',payload:{taskId:task.id,attemptId}});
  try{
   const view=store.artifacts.register({runId:run.id,taskId:task.id,attemptId,deviceId:task.executionTarget?.deviceId??null},manifest,parseArtifactOutputs(task.command.execution.outputs));
   task.artifactCollectionId=view.collectionId;store.save(run,'artifacts.registered');
  }catch(error){if(error instanceof ArtifactError){task.state='failed';task.error=task.evidenceClosure?'evidence_unavailable':error.message;store.save(run,'task.failed');return;}throw error;}
 }
 if(reconcileArchivedTask(store,run,task))return;
 const view=store.artifacts.view(task.artifactCollectionId),file=view.files.find(file=>file.state==='uploading');
 if(file){
  const permit=store.artifacts.permit(view.collectionId,file.candidateId);
  await rpc.call({operation:'artifacts.upload',payload:{taskId:task.id,attemptId,collectionId:view.collectionId,candidateId:file.candidateId,uploadPath:`/artifact-uploads/${teamId}/${view.collectionId}/${file.candidateId}`,uploadToken:permit.token,expiresAt:permit.expiresAt}});
 }
 reconcileArchivedTask(store,run,task);
}

/** A failure conclusion needs independent stop evidence; it never verifies missing output. */
export function beginEvidenceClosure(store:DemoStore,run:DemoRun,task:DemoTask,now=Date.now()):boolean {
 const attemptId=task.command?.command?.scope?.attemptId;if(!attemptId)return false;
 if(task.evidenceClosure)return task.evidenceClosure.attemptId===attemptId;
 const source=store.sources.get(task.id,attemptId)?.source,stop=source?.stop;
 // The durable stop request proves the exhausted repair policy; a later resolved
 // scan does not undo the fault that already stopped this execution.
 const seal=store.seals.get(task.id,attemptId)?.seal,review=task.evidenceReview,incident=store.observation.get(task.id,attemptId);
 const sealReady=seal?.protocolVersion===2&&review?.phase==='exhausted'&&review.attemptId===attemptId&&review.sealId===seal.sealId&&incident?.state==='open'&&['event_gap','observation_gap','observation_failure'].includes(incident.reason);
 if((!source?.repair||!stop?.receipt?.stoppedAt)&&!sealReady)return false;
 const before=structuredClone(task),auditLength=run.audit.length,updatedAt=run.updatedAt;
 task.evidenceClosure=source?.repair&&stop?.receipt?.stoppedAt
  ?{attemptId,stopId:stop.stopId,stoppedAt:stop.receipt.stoppedAt,decidedAt:new Date(now).toISOString(),reason:'evidence_unavailable'}
  :{basis:'failure_seal',attemptId,sealId:seal!.sealId,stoppedAt:(seal as Extract<typeof seal,{protocolVersion:2}>).stoppedAt,decidedAt:new Date(now).toISOString(),reason:'evidence_unavailable'};
 task.error='evidence_unavailable';task.archiveDeadline??=new Date(now+15*60000).toISOString();task.state='archiving';
 try{store.save(run,'task.evidence_unavailable');}catch(error){for(const key of Object.keys(task))delete (task as any)[key];Object.assign(task,before);run.audit.splice(auditLength);run.updatedAt=updatedAt;throw error;}return true;
}
