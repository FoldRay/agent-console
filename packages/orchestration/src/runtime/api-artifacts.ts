import {createHash} from 'node:crypto';
import {ArtifactError,parseArtifactOutputs,externalJobLimits} from '@agent-console/contracts';
import type {ExternalJobSnapshot} from '@agent-console/contracts';
import {HttpJobError} from '@agent-console/adapters';
import type {HttpJobClient} from '@agent-console/adapters';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
import {archivedSummary} from './task-artifacts.ts';
const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const limits={fileBytes:externalJobLimits.fileBytes,totalBytes:externalJobLimits.files*externalJobLimits.fileBytes+65536};
/** One file per tick; completed transfers survive restarts independently of the Task pointer. */
export async function archiveApiResult(store:DemoStore,run:DemoRun,task:DemoTask,snapshot:ExternalJobSnapshot,client:HttpJobClient|undefined,now:()=>number){
 const binding=task.external!,result=snapshot.result!;
 if(run.cancelRequested){task.state='cancelled';task.error=null;store.save(run,'api.archive_cancelled');return;}
 if(!task.archiveDeadline){task.archiveDeadline=new Date(now()+15*60000).toISOString();task.state='archiving';store.save(run,'api.archiving');}
 if(Date.parse(task.archiveDeadline)<=now()){task.state='failed';task.error='artifact_archive_deadline';store.save(run,'api.archive_failed');return;}
 if((binding.archiveRetryAt??0)>now())return;
 task.state='archiving';
 try{
  const text=result.text.trim()?result.text:`已生成文件：\n${result.files.map(f=>`- ${f.name}`).join('\n')}`;
  const summary=Buffer.from(text);
  if(!task.artifactCollectionId){
   const declarations=(task.node.outputs??[]).map(output=>({...output}));
   for(const file of result.files){
    if(file.name.toLowerCase()==='result.md')throw new ArtifactError('api_output_name_conflict');
    const existing=declarations.find(d=>d.path===file.name);
    if(existing)existing.required=true;else declarations.push({path:file.name,required:true});
   }
   const outputs=parseArtifactOutputs(declarations);
   const candidates=[{path:'result.md',bytes:summary.length,sha256:hash(summary)},...result.files.map(f=>({path:f.name,bytes:f.bytes,sha256:f.sha256}))];
   const files=outputs.flatMap(output=>{const file=candidates.find(f=>f.path===output.path);return file?[{...output,...file,candidateId:`file-${String(candidates.indexOf(file)).padStart(2,'0')}`}]:[];});
   const manifest={version:1,collectionId:hash(JSON.stringify([task.id,binding.attemptId,outputs,candidates])),taskId:task.id,attemptId:binding.attemptId,createdAt:new Date(Date.parse(task.archiveDeadline)-15*60000).toISOString(),outputs,files,issues:outputs.filter(o=>!candidates.some(f=>f.path===o.path)).map(o=>({...o,code:'missing'}))};
   const view=store.artifacts.register({runId:run.id,taskId:task.id,attemptId:binding.attemptId,deviceId:null},manifest,outputs,Date.parse(manifest.createdAt),limits);
   task.artifactCollectionId=view.collectionId;store.save(run,'api.artifacts_registered');
  }
  let view=store.artifacts.view(task.artifactCollectionId);
  if(view.issues.some(i=>i.required)){task.state='failed';task.error='required_output_missing_or_invalid';store.save(run,'api.archive_failed');return;}
  const file=view.files.find(f=>f.state!=='available');
  if(file){
   const source=result.files.find(f=>f.name===file.path);
   if(source&&!client)throw new HttpJobError('external_endpoint_unavailable');
   const body=source?client!.download(source):(async function*(){yield summary;})();
   const permit=store.artifacts.permit(view.collectionId,file.candidateId,now());
   const cancellable=(async function*(){for await(const chunk of body){if(run.cancelRequested)throw new ArtifactError('api_archive_cancelled');yield chunk;}})();
   await store.artifacts.upload(view.collectionId,file.candidateId,permit.token,cancellable,async owner=>{
    if(owner.runId!==run.id||owner.taskId!==task.id||owner.attemptId!==binding.attemptId)throw new ArtifactError('artifact_scope_mismatch');
    if(run.cancelRequested)throw new ArtifactError('api_archive_cancelled');
   },now);
   view=store.artifacts.view(view.collectionId);
  }
  delete binding.archiveRetryAt;task.error=null;
  if(view.complete&&view.requiredComplete){task.artifact=archivedSummary(store,task);task.state='succeeded';}
  store.save(run,task.state==='succeeded'?'api.succeeded':'api.file_archived');
 }catch(error){
  if(run.cancelRequested){task.state='cancelled';task.error=null;}
  else if(error instanceof ArtifactError&&['invalid_artifact_contract','artifact_scope_mismatch','artifact_collection_conflict','artifact_collection_limit','api_output_name_conflict'].includes(error.message)){task.state='failed';task.error=error.message;}
  else{task.error=error instanceof ArtifactError||error instanceof HttpJobError?error.message:'api_archive_unavailable';binding.archiveRetryAt=now()+5000;}
  store.save(run,task.state==='archiving'?'api.archive_retry':'api.archive_failed');
 }
}
