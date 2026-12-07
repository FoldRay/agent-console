import {sameHostScope,sameApprovalScope,parseApprovalRequest,parseApprovalResponse,isPlainAgentMessage,createApproval,respondToApproval,expireApproval,closeApproval,recordApprovalDelivery} from '@agent-console/contracts';
import type {ExecutionEvidenceManifest,HostSeal,ControlEvidenceRecord,ApprovalEvidenceRecord,ExecutionEvidenceAssessment,ApprovalState,ApprovalRequest,SessionResume} from '@agent-console/contracts';
export const canonicalEvidence=(value:unknown):string=>JSON.stringify(sort(value));
function sort(v:unknown):unknown {return Array.isArray(v)?v.map(sort):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,sort(x)])):v;}
const same=(a:unknown,b:unknown)=>canonicalEvidence(a)===canonicalEvidence(b);
interface Input {manifest:ExecutionEvidenceManifest;seal:HostSeal;controls:ControlEvidenceRecord[];approvals:ApprovalEvidenceRecord[];events:Array<Record<string,any>>;expiredMessages?:Array<{seq:number;eventType:string}>;decisions:Record<string,unknown>;sourceFailure:boolean;conflict:boolean;resume?:SessionResume}
/** Replays the same approval state machine as the Host. Never synthesizes missing mapped events. */
export function verifyExecutionEvidence(input:Input,now=Date.now()):ExecutionEvidenceAssessment {
 const {manifest,seal,controls,approvals}=input;
 const result=(state:ExecutionEvidenceAssessment['state'],reason:string):ExecutionEvidenceAssessment=>({ruleVersion:1,evidenceId:manifest.evidenceId,sealId:seal.sealId,state,reason,checkedAt:new Date(now).toISOString(),approvalCount:manifest.approvals.interactionCount,missingRecords:Math.max(0,manifest.finalSeq-input.events.length-(input.expiredMessages?.length??0))});
 const unknown=(why:string)=>result('unknown',why),conflict=(why:string)=>result('conflict',why);
 if(input.conflict)return conflict('existing_observation_conflict');
 if(input.sourceFailure||seal.protocolVersion!==1)return unknown('source_impact_unknown');
 if(!sameHostScope(manifest.scope,seal.scope)||seal.sealId!==manifest.sealId||seal.finalSeq!==manifest.finalSeq)return conflict('seal_binding_conflict');
 if(controls.length!==manifest.finalSeq||approvals.length!==manifest.approvals.finalSeq||controls.some((r,i)=>r.seq!==i+1)||approvals.some((r,i)=>r.seq!==i+1))return unknown('evidence_pages_missing');
 const present=new Map(input.events.map(e=>[e.seq,e]));
 const expired=new Map((input.expiredMessages??[]).map(e=>[e.seq,e]));
 if(expired.size!==(input.expiredMessages?.length??0)||[...expired.values()].some(e=>!Number.isSafeInteger(e.seq)||e.seq<1||e.seq>manifest.finalSeq||e.eventType!=='agent.message'||present.has(e.seq)))return conflict('event_boundary_conflict');
 for(const row of controls)if(expired.has(row.seq)&&row.kind!=='message')return conflict('event_content_conflict');
 if(present.size!==input.events.length||input.events.some(e=>!Number.isSafeInteger(e.seq)||e.seq<1||e.seq>manifest.finalSeq))return conflict('event_boundary_conflict');
 for(const row of controls){const e=present.get(row.seq);if(!e)continue;const {seq,...body}=e;if(row.kind==='message'?!isPlainAgentMessage(body):!same(row.event,body))return conflict('event_content_conflict');}
 const critical=controls.filter(r=>r.kind==='critical').map(r=>({...r.event,seq:r.seq}) as Record<string,any>);
 const allowed=new Set(['host.started','session.bound','execution.resuming','controller.acquired','controller.disconnected','execution.cancel_requested','execution.ended','native.exited','native.cleanup','approval.requested','approval.evidence','approval.closed','tool.started','tool.finished','skill.read']);
 if(critical.some(e=>!allowed.has(e.type)))return unknown('unsupported_control_event');
 const first=critical[0],starts=critical.filter(e=>e.type==='host.started'),exits=critical.filter(e=>e.type==='native.exited'),ends=critical.filter(e=>e.type==='execution.ended');
 if(starts.length!==1||first?.seq!==1||first.type!=='host.started'||!sameHostScope({hostInstanceId:first.hostInstanceId,attemptId:first.attemptId,sessionBindingId:first.sessionBindingId},manifest.scope)||first.controlEvidenceProtocol!==1)return conflict('start_binding_conflict');
 if(exits.length!==1||exits[0]!.seq!==seal.exitSeq||ends.length!==1||ends[0]!.seq>=seal.exitSeq)return unknown('execution_boundary_unconfirmed');
 const sessions=critical.filter(e=>e.type==='session.bound'),resumes=critical.filter(e=>e.type==='execution.resuming');
 if(!sessions.length||sessions.some(e=>typeof e.nativeSessionId!=='string'||!e.nativeSessionId||e.nativeSessionId!==sessions[0]!.nativeSessionId))return unknown('session_binding_unconfirmed');
 if(input.resume?resumes.length!==1||resumes[0]!.priorAttemptId!==input.resume.priorAttemptId||resumes[0]!.nativeSessionId!==input.resume.nativeSessionId||sessions[0]!.nativeSessionId!==input.resume.nativeSessionId:resumes.length!==0)return conflict('session_binding_conflict');
 const exit=exits[0]!,end=ends[0]!;
 if(exit.code!==0||exit.signal!==null||exit.spawnFailed!==false||exit.turnEndObserved!==true||end.status!=='completed')return unknown('execution_not_successful');
 if(critical.some(e=>e.seq>exit.seq&&!['controller.disconnected'].includes(e.type)))return conflict('control_after_exit');
 if(critical.some(e=>e.type==='execution.cancel_requested'))return unknown('cancellation_recorded');
 let generation=0;const tools=new Map<string,boolean>(),requests=new Map<string,ApprovalRequest>(),accepted=new Set<string>();
 try{
  for(const event of critical){
   if(event.type==='controller.acquired'){if(event.generation!==generation+1)return conflict('controller_order_conflict');generation=event.generation;}
   if(event.type==='tool.started'){if(typeof event.toolId!=='string'||tools.has(event.toolId))return conflict('tool_order_conflict');tools.set(event.toolId,false);}
   if(event.type==='tool.finished'){if(typeof event.toolId!=='string'||!tools.has(event.toolId)||tools.get(event.toolId))return conflict('tool_order_conflict');tools.set(event.toolId,true);}
   if(event.type==='approval.requested'){const request=parseApprovalRequest(event.request);if(!sameHostScope(request.scope,manifest.scope)||requests.has(request.scope.interactionId))return conflict('approval_request_conflict');requests.set(request.scope.interactionId,request);}
   if(event.type==='approval.evidence'||event.type==='approval.closed'){
    const request=requests.get(event.scope?.interactionId);if(!request||!sameApprovalScope(request.scope,event.scope))return conflict('approval_request_conflict');
    if(event.type==='approval.evidence'){if(event.evidence!=='native_accepted')return unknown('approval_native_unknown');accepted.add(request.scope.interactionId);}
   }
  }
 }catch{return conflict('invalid_control_record');}
 if([...tools.values()].some(done=>!done))return unknown('tool_outcome_unknown');
 if(requests.size!==manifest.approvals.interactionCount)return conflict('approval_set_conflict');
 const states=new Map<string,ApprovalState>(),last=new Map<string,ApprovalEvidenceRecord>(),nativeAccepted=new Set<string>(),effectOwners=new Map<string,string>(),claimedEffects=new Set<string>();
 try{
  for(const row of approvals){
   const request=row.state.request,id=request.scope.interactionId,prior=states.get(id);if(!sameHostScope(request.scope,manifest.scope)||!same(request,requests.get(id)))return conflict('approval_request_conflict');
   let expected:ApprovalState;
   if(row.event==='registered'){if(prior)return conflict('approval_history_conflict');expected=createApproval(request);}
   else{
    if(!prior)return conflict('approval_history_conflict');
    if(row.event==='response_received'){
     if(!row.state.response||!input.decisions[id]||!same(parseApprovalResponse(input.decisions[id]),row.state.response))return unknown('platform_decision_missing');
     expected=respondToApproval(prior,row.state.response,row.occurredAt).state;
    }else if(row.event==='expired')expected=expireApproval(prior,row.occurredAt).state;
    else if(row.event==='closed')expected=closeApproval(prior).state;
    else if(row.event==='delivery_claimed'){const effect=row.outbox.find(e=>e.kind==='deliver'&&e.status==='claimed');if(!effect||!last.get(id)?.outbox.some(e=>e.effectId===effect.effectId&&e.status==='pending'))return conflict('approval_receipt_conflict');claimedEffects.add(effect.effectId);expected=recordApprovalDelivery(prior,prior.response!.responseId,'unknown',row.occurredAt).state;}
    else if(row.event==='delivery_state')expected=recordApprovalDelivery(prior,prior.response!.responseId,row.state.status==='applied'?'native_accepted':row.state.status==='rejected'?'native_rejected':'unknown',row.occurredAt).state;
    else if(row.event==='stop_claimed'){if(prior.status!=='expired')return conflict('approval_history_conflict');expected=prior;}
    else{
     const [,evidence,...parts]=row.event.split(':'),effectId=parts.join(':'),effect=row.outbox.find(e=>e.effectId===effectId);if(!effect||effect.kind==='deliver'&&!claimedEffects.has(effectId))return conflict('approval_receipt_conflict');
     if(effect.kind==='deliver'){
      if(!['unknown','native_accepted','native_rejected'].includes(evidence!))return conflict('approval_receipt_conflict');
      expected=recordApprovalDelivery(prior,prior.response!.responseId,evidence as 'unknown'|'native_accepted'|'native_rejected',row.occurredAt).state;
      if(evidence==='native_accepted')nativeAccepted.add(id);
     }else{if(!['unknown','stop_confirmed'].includes(evidence!))return conflict('approval_receipt_conflict');expected=prior;}
     if(effect.status!==(evidence==='unknown'?'unknown':'done'))return conflict('approval_receipt_conflict');
    }
   }
   if(!same(expected,row.state))return conflict('approval_transition_conflict');
   for(const effect of row.outbox){const owner=effectOwners.get(effect.effectId);if(owner&&owner!==id)return conflict('approval_effect_conflict');effectOwners.set(effect.effectId,id);}
   const before=last.get(id);if(before)for(const effect of before.outbox){const next=row.outbox.find(e=>e.effectId===effect.effectId);if(!next||effect.kind!==next.kind||['done','cancelled'].includes(effect.status)&&next.status!==effect.status)return conflict('approval_effect_conflict');}
   states.set(id,expected);last.set(id,row);
  }
 }catch{return conflict('approval_history_conflict');}
 if(states.size!==requests.size)return unknown('approval_history_missing');
 for(const [id,state] of states){const row=last.get(id)!;
  if(row.outbox.some(e=>['pending','claimed','unknown'].includes(e.status))||['pending','dispatching','delivery_unknown','expired'].includes(state.status))return unknown('approval_outcome_unknown');
  if(state.response){if(!same(input.decisions[id],state.response))return unknown('platform_decision_missing');if(state.status!=='applied'||!nativeAccepted.has(id)||!accepted.has(id))return unknown('approval_native_unknown');}
  else if(state.status!=='closed'||nativeAccepted.has(id)||accepted.has(id))return unknown('approval_outcome_unknown');
 }
 return result('verified','control_and_approvals_verified');
}
