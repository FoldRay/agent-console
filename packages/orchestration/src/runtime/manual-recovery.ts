import { beginDomainTransaction } from './transaction.ts';
import {parentIndexes} from '@agent-console/workflow';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
export interface ManualRecoveryInput {requestId:string;taskId:string;expectedAttemptId:string}
export function parseManualRecovery(value:unknown):ManualRecoveryInput {
 if(!value||typeof value!=='object'||Object.keys(value).sort().join()!=='expectedAttemptId,requestId,taskId'||!Object.values(value).every(v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)))throw new Error('invalid_recovery_request');
 const {requestId,taskId,expectedAttemptId}=value as ManualRecoveryInput;return {requestId,taskId,expectedAttemptId};
}
export function recoveryDeadline(run:DemoRun,task:DemoTask) {
 return Math.min(task.recovery?Date.parse(task.recovery.deadline):Date.parse(task.command?.command?.issuedAt)+task.command?.execution?.executionTimeoutMs,run.kind==='supervisor'?Date.parse(run.supervisor.deadline):Infinity);
}
/** Projection is advisory. The POST additionally verifies live daemon ownership and exit evidence. */
export function manualRecoveryReason(store:DemoStore,run:DemoRun,task:DemoTask,capable:boolean,now=Date.now()):string|null {
  if(task.evidenceClosure)return 'recovery_observation_unconfirmed';
  if(task.command?.command?.scope?.attemptId&&store.observation.get(task.id,task.command.command.scope.attemptId)?.state==='open')return 'recovery_observation_unconfirmed';
 if(run.cancelRequested||task.state==='cancelled')return 'recovery_cancelled';
 if(task.state!=='failed')return 'recovery_task_not_failed';
 if(!task.command||!task.sessionId||task.recoveryRejection)return 'recovery_session_unavailable';
 if(!task.executionTarget||!capable)return 'recovery_capability_or_authorization_changed';
 if(!Number.isFinite(recoveryDeadline(run,task))||now+1000>recoveryDeadline(run,task))return 'recovery_deadline_expired';
 if(run.kind==='supervisor'){
  const round=run.supervisor.rounds.at(-1);
  if(run.supervisor.final||run.supervisor.stopReason||!round||!(task.purpose==='decision'?round.taskId===task.id&&!round.applied:round.actionTaskIds.includes(task.id)))return 'recovery_decision_consumed';
 }
 const events=store.events(task.id),ended=events.filter(e=>e.type==='execution.ended'),exit=events.filter(e=>['native.exited','host.failed'].includes(e.type)).at(-1),sessions=events.filter(e=>e.type==='session.bound');
 if(!events.length||events.at(-1)?.seq!==task.cursor||ended.length!==1||!['failed','interrupted'].includes(ended[0].status)||!exit||exit.seq<=ended[0].seq||exit.turnEndObserved!==true||exit.spawnFailed!==false||!((Number.isInteger(exit.code)&&exit.code>=0&&exit.code<=255)||(ended[0].status==='interrupted'&&typeof exit.signal==='string'&&exit.signal.length>0))||!sessions.length||sessions.some(e=>e.nativeSessionId!==task.sessionId)||events.some(e=>['execution.cancel_requested','host.failed'].includes(e.type)))return 'recovery_outcome_unconfirmed';
 if(events.some(e=>e.type==='approval.requested'&&!task.approvals[e.request?.scope?.interactionId]))return 'recovery_tool_outcome_unconfirmed';
 if(Object.entries(task.approvals).some(([id,a])=>['pending','dispatching','delivery_unknown'].includes(a.status)||(task.decisions[id]?.decision==='allow'&&a.status!=='applied')))return 'recovery_tool_outcome_unconfirmed';
 return null;
}
export function acceptManualRecovery(store:DemoStore,run:DemoRun,task:DemoTask,input:ManualRecoveryInput,actor:string,now=Date.now()) {
 const before=structuredClone(run),deadline=recoveryDeadline(run,task),at=new Date(now).toISOString();
 const receipt={accepted:true,requestId:input.requestId,taskId:task.id,priorAttemptId:input.expectedAttemptId,acceptedAt:at};
 const transaction=beginDomainTransaction(store.db);
 try{
  store.db.prepare('INSERT INTO demo_recovery_requests VALUES(?,?,?,?,?)').run(input.requestId,run.id,JSON.stringify(input),actor,JSON.stringify(receipt));
  task.recovery={failedAttemptId:input.expectedAttemptId,attempts:task.recovery?.attempts??0,manualAttempts:task.recovery?.manualAttempts??0,mode:'manual',requestId:input.requestId,firstFailureAt:task.recovery?.firstFailureAt??at,deadline:new Date(deadline).toISOString(),nextRetryAt:at,reason:task.error??'failed'};
  task.state='recovering';task.waitReason=null;
  if(run.kind==='workflow'){
   const descendants=new Set([run.tasks.indexOf(task)]);
   for(let pass=0;pass<run.tasks.length;pass++)for(let i=0;i<run.tasks.length;i++)if(parentIndexes(run.workflow,i).some(p=>descendants.has(p)))descendants.add(i);
   for(const i of descendants){const child=run.tasks[i]!;if(!child.command&&child.state==='skipped'){child.state='queued';child.waitReason='dependencies';}}
   run.state='running';
  }else{
   task.approvalTimeoutAcknowledged=true;run.supervisor.error=null;
   run.state=run.supervisor.paused?'paused':task.purpose==='decision'?'deciding':'waiting_tasks';
  }
  store.save(run,'task.manual_recovery_requested:'+task.id);transaction.commit();store.trackRecoveredRun(run);return receipt;
 }catch(error){transaction.rollback();for(const [index,saved] of before.tasks.entries()){const target=run.tasks[index]!;for(const key of Object.keys(target))delete (target as any)[key];Object.assign(target,saved);}const tasks=run.tasks;Object.assign(run,before,{tasks});throw error;}
}
