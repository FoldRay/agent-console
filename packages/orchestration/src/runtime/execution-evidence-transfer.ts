import {parseExecutionEvidenceReceipt,sameHostScope} from '@agent-console/contracts';
import type {DemoCall} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
interface Rpc {online():boolean;call(call:DemoCall):Promise<any>}
export async function syncExecutionEvidence(store:DemoStore,taskId:string,attemptId:string,rpc:Rpc,now=Date.now()):Promise<void>{
 const state=store.executionEvidence.get(taskId,attemptId);if(!state||state.error==='evidence_conflict'||state.source.state==='unsupported')return;
 try{
  if(!rpc.online())throw Error('source_unavailable');
  for(const kind of ['control','approval'] as const){const current=store.executionEvidence.get(taskId,attemptId)!;
   const value=await rpc.call({operation:'task.evidence',payload:{taskId,attemptId,kind,afterSeq:kind==='control'?current.controlThrough:current.approvalThrough,limit:64}});
   if(value?.kind!==kind)throw Error('evidence_conflict');store.executionEvidence.receive(taskId,attemptId,value,now);
   const source=store.executionEvidence.get(taskId,attemptId)!.source;if(source.seal)store.seals.receive(taskId,source.scope,source.seal);
  }
  const receipt=store.executionEvidence.receipt(taskId,attemptId);
  if(receipt){const ack=parseExecutionEvidenceReceipt(await rpc.call({operation:'task.evidence.ack',payload:{taskId,attemptId,receipt}}));if(!sameHostScope(ack.scope,receipt.scope)||ack.evidenceId!==receipt.evidenceId||ack.controlThroughSeq!==receipt.controlThroughSeq||ack.approvalThroughSeq!==receipt.approvalThroughSeq)throw Error('evidence_conflict');}
  store.executionEvidence.finish(taskId,attemptId,null,receipt,now);store.executionEvidence.assess(taskId,attemptId,now);
 }catch(error){
  if(error instanceof Error&&error.message==='worker_lease_lost')throw error;
  const conflict=error instanceof Error&&['evidence_conflict','invalid_execution_evidence','event_scope_mismatch','scope_mismatch','seal_conflict'].includes(error.message);
  store.executionEvidence.finish(taskId,attemptId,conflict?'evidence_conflict':'source_unavailable',null,now);
  if(conflict)store.observation.record(taskId,attemptId,'event_conflict',store.attempt(taskId,attemptId).cursor??0,null,now);
 }
}
export async function transferExecutionEvidence(store:DemoStore,connection:(run:DemoRun,task:DemoTask)=>Rpc,now=Date.now()):Promise<void>{
 for(const item of store.executionEvidence.claim(now)){const run=store.get(item.runId),task=run.tasks.find(t=>t.id===item.taskId);if(!task)continue;
  try{await syncExecutionEvidence(store,item.taskId,item.attemptId,connection(run,task),now);}catch(error){if(error instanceof Error&&error.message==='worker_lease_lost')throw error;store.executionEvidence.finish(item.taskId,item.attemptId,'source_unavailable',null,now);}
 }
}
