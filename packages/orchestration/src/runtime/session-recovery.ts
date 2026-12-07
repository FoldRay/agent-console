import {randomUUID} from 'node:crypto';
import {parseArtifactOutputs,parseRegisteredStart,sameHostScope} from '@agent-console/contracts';
import type {DemoCall} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';

export interface RecoveryPolicy {version:1;maxRetries:2;delaysMs:[5000,15000];maxWindowMs:600000}
export interface TaskRecovery {failedAttemptId:string;attempts:number;firstFailureAt:string;deadline:string;nextRetryAt:string;reason:string;mode?:'automatic'|'manual';manualAttempts?:number;requestId?:string}
export const recoveryPolicy = ():RecoveryPolicy => ({version:1,maxRetries:2,delaysMs:[5000,15000],maxWindowMs:600000});
export function stoppedAttempt(task:DemoTask,snapshot:any):boolean {
  const scope=task.command?.command?.scope;
  return !!scope && !snapshot?.cancellation && snapshot?.start?.commandId===task.command.command.commandId && snapshot.start.status==='exit_recorded' && snapshot.host?.status==='exit_recorded' && sameHostScope(snapshot.host.scope??{},scope) && sameHostScope(snapshot.start.scope??{},scope);
}
/** Only bridge-classified provider failures with fully observed, safe tool outcomes qualify. */
export function recoveryEligible(task:DemoTask,events:any[],snapshot:any):boolean {
  const endings=events.filter(e=>e.type==='execution.ended'),ended=endings[0];
  const exits=events.filter(e=>e.type==='native.exited'||e.type==='host.failed'),exit=exits.at(-1);
  const sessions=events.filter(e=>e.type==='session.bound');
  return stoppedAttempt(task,snapshot) && endings.length===1 && ended.status==='failed' && ended.failure==='provider_unavailable' &&
    !!exit && exit.type==='native.exited' && exit.seq>ended.seq && exit.turnEndObserved===true && exit.spawnFailed===false && exit.signal===null && [0,1].includes(exit.code) &&
    !!task.sessionId && sessions.length>0 && sessions.every(e=>e.nativeSessionId===task.sessionId) &&
    !events.some(e=>e.type==='execution.cancel_requested'||e.type==='host.failed') &&
    Object.entries(task.approvals).every(([id,a])=> !['expired','rejected','pending','dispatching','delivery_unknown'].includes(a.status) && task.decisions[id]?.decision!=='deny' && (task.decisions[id]?.decision!=='allow'||a.status==='applied'));
}
export function scheduleRecovery(store:DemoStore,run:DemoRun,task:DemoTask,events:any[],snapshot:any,capable:boolean,now=Date.now()):boolean {
  if(task.evidenceClosure)return false;
  if(task.command?.command?.scope?.attemptId&&store.observation.get(task.id,task.command.command.scope.attemptId)?.state==='open')return false;
  const policy=run.recoveryPolicy;
  if(!capable||!task.executionTarget||run.cancelRequested||!policy||JSON.stringify(policy)!==JSON.stringify(recoveryPolicy())||!recoveryEligible(task,events,snapshot))return false;
  const attempts=task.recovery?.attempts??0;if(attempts>=policy.maxRetries)return false;
  const deadline=Math.min(task.recovery?Date.parse(task.recovery.deadline):Date.parse(task.command.command.issuedAt)+task.command.execution.executionTimeoutMs,
    task.recovery?Date.parse(task.recovery.firstFailureAt)+policy.maxWindowMs:now+policy.maxWindowMs,run.kind==='supervisor'?Date.parse(run.supervisor.deadline):Infinity);
  const next=now+policy.delaysMs[attempts]!;if(!Number.isFinite(deadline)||next+1000>deadline)return false;
  const before=structuredClone(task),auditLength=run.audit.length;
  task.recovery={mode:'automatic',manualAttempts:task.recovery?.manualAttempts??0,failedAttemptId:task.command.command.scope.attemptId,attempts,firstFailureAt:task.recovery?.firstFailureAt??new Date(now).toISOString(),deadline:new Date(deadline).toISOString(),nextRetryAt:new Date(next).toISOString(),reason:'provider_unavailable'};
  task.state='recovering';task.error='provider_unavailable';
  try{store.save(run,'task.recovery_scheduled');}catch(error){Object.assign(task,before);if(!before.recovery)delete task.recovery;run.audit.splice(auditLength);throw error;}
  return true;
}
/** Backoff has no live execution; cancellation and expiry do not require an online device. */
export function reconcileRecovery(store:DemoStore,run:DemoRun,task:DemoTask,now=Date.now()):boolean {
  if(task.state!=='recovering'||!task.recovery)return false;
  if(!run.cancelRequested&&now+1000<=Date.parse(task.recovery.deadline))return false;
  task.state=run.cancelRequested?'cancelled':'failed';task.error=run.cancelRequested?null:(now>=Date.parse(task.recovery.deadline)?'recovery_deadline_expired':'recovery_budget_exhausted');store.save(run,`task.${task.state}`);return true;
}
/** Preserve every existing prior output before another Attempt can modify the worktree. */
export async function preserveRecoveryOutputs(store:DemoStore,run:DemoRun,task:DemoTask,rpc:{call:(call:DemoCall)=>Promise<any>},teamId:string):Promise<boolean> {
  const attemptId=task.command.command.scope.attemptId;
  if(!task.artifactCollectionId){
    const manifest=await rpc.call({operation:'artifacts.collect',payload:{taskId:task.id,attemptId}});
    const view=store.artifacts.register({runId:run.id,taskId:task.id,attemptId,deviceId:task.executionTarget!.deviceId},manifest,parseArtifactOutputs(task.command.execution.outputs));
    task.artifactCollectionId=view.collectionId;store.save(run,'artifacts.recovery_preserved');
  }
  if(reconcileRecovery(store,run,task))return false;
  const view=store.artifacts.view(task.artifactCollectionId),file=view.files.find(f=>f.state==='uploading');
  if(file){const permit=store.artifacts.permit(view.collectionId,file.candidateId);
    await rpc.call({operation:'artifacts.upload',payload:{taskId:task.id,attemptId,collectionId:view.collectionId,candidateId:file.candidateId,uploadPath:`/artifact-uploads/${teamId}/${view.collectionId}/${file.candidateId}`,uploadToken:permit.token,expiresAt:permit.expiresAt}});
  }
  if(reconcileRecovery(store,run,task))return false;
  const preserved=store.artifacts.view(view.collectionId);
  if(preserved.issues.some(issue=>issue.code!=='missing'))throw new Error('recovery_outputs_not_preserved');
  return preserved.complete;
}
export function prepareRecovery(store:DemoStore,run:DemoRun,task:DemoTask,now=Date.now()) {
  if(task.command?.command?.scope?.attemptId&&store.observation.get(task.id,task.command.command.scope.attemptId)?.state==='open')throw new Error('recovery_observation_unconfirmed');
  const recovery=task.recovery;
  if(task.state!=='recovering'||!recovery||run.cancelRequested||now<Date.parse(recovery.nextRetryAt)||now+1000>Date.parse(recovery.deadline)||(recovery.mode!=='manual'&&recovery.attempts>=2)||!task.sessionId||!task.artifactCollectionId)throw new Error('recovery_unavailable');
  const collection=store.artifacts.get(task.artifactCollectionId),view=store.artifacts.view(task.artifactCollectionId);
  if(collection.taskId!==task.id||collection.runId!==run.id||collection.attemptId!==task.command.command.scope.attemptId||!view.complete||view.issues.some(issue=>issue.code!=='missing'))throw new Error('recovery_outputs_unconfirmed');
  const prior=parseRegisteredStart(task.command);
  const facts=view.files.map(({path,bytes,sha256})=>({path,bytes,sha256}));
  const prompt=`继续本 Session 尚未完成的原任务。${recovery.mode==='manual'?'用户请求恢复上轮未完成的任务':'上一轮因模型服务暂时不可用而终止'}，平台已确认进程退出；原工作树保留。已封存的文件事实：${JSON.stringify(facts)}。未获得的输出：${JSON.stringify(view.issues.map(({path,code})=>({path,code})))}。先依据原会话上下文和这些事实确定剩余工作，不要从头重复已经确认完成的操作；仅在确有必要时修改既有输出。沿用原任务的文件清单、技能与审批限制，不扩大权限。完成剩余输出并写入 result.md。`;
  const before=structuredClone(task),auditLength=run.audit.length,remaining=Math.min(prior.execution.executionTimeoutMs,Date.parse(recovery.deadline)-now);
  const command=parseRegisteredStart({...prior,command:{protocolVersion:1,commandId:randomUUID(),scope:{hostInstanceId:randomUUID(),attemptId:randomUUID(),sessionBindingId:randomUUID()},issuedAt:new Date(now).toISOString(),expiresAt:recovery.deadline},recovery:{priorCommandId:prior.command.commandId,priorAttemptId:prior.command.scope.attemptId,nativeSessionId:task.sessionId},execution:{...prior.execution,prompt,executionTimeoutMs:remaining,approvalWaitMs:Math.min(prior.execution.approvalWaitMs,remaining)}});
  Object.assign(task,{command,input:prompt,state:'dispatching',startRequested:false,cursor:0,sessionId:null,error:null,artifact:null,approvals:{},decisions:{},manualApprovalRequired:task.manualApprovalRequired||recovery.mode==='manual',recovery:{...recovery,attempts:recovery.attempts+(recovery.mode==='manual'?0:1),manualAttempts:(recovery.manualAttempts??0)+(recovery.mode==='manual'?1:0)}});
  for(const key of ['artifactCollectionId','archiveDeadline','observedAt','approvalSources','approvalTimeoutAcknowledged','recoveryRejection'] as const)delete task[key];
  try{store.save(run,'task.recovery_prepared');}catch(error){for(const key of Object.keys(task))delete (task as any)[key];Object.assign(task,before);run.audit.splice(auditLength);throw error;}
}
