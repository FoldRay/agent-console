import {parseHostSeal} from './observation-seal.ts';
import type {HostSeal} from './observation-seal.ts';
import {parseHostScope,sameHostScope} from './host-control.ts';
import type {HostScope} from './host-control.ts';
import {parseApprovalRequest,parseApprovalResponse,sameApprovalScope} from './approval.ts';
import type {ApprovalRequest,ApprovalResponse} from './approval.ts';
export interface EvidenceApprovalState {request:ApprovalRequest;status:'pending'|'dispatching'|'delivery_unknown'|'applied'|'rejected'|'expired'|'closed';response?:ApprovalResponse}
export interface EvidenceOutbox {effectId:string;kind:'deliver'|'stop';status:'pending'|'claimed'|'done'|'unknown'|'cancelled'}
export interface ApprovalEvidenceRecord {seq:number;event:string;occurredAt:number;state:EvidenceApprovalState;outbox:EvidenceOutbox[]}
export interface ApprovalEvidenceSeal {protocolVersion:1;scope:HostScope;sealId:string;finalSeq:number;interactionCount:number;sealedAt:string}
export interface ControlEvidenceRecord {seq:number;eventType:string;kind:'message'|'critical';event:Record<string,unknown>|null}
export interface ExecutionEvidenceManifest {protocolVersion:1;scope:HostScope;evidenceId:string;sealId:string;finalSeq:number;approvals:ApprovalEvidenceSeal;sealedAt:string}
export interface ControlEvidencePage {protocolVersion:1;scope:HostScope;afterSeq:number;nextSeq:number;lastSeq:number;records:ControlEvidenceRecord[]}
export interface ApprovalEvidencePage {protocolVersion:1;scope:HostScope;afterSeq:number;nextSeq:number;lastSeq:number;records:ApprovalEvidenceRecord[]}
function invalid():never{throw Error('invalid_execution_evidence');}
function object(v:unknown,keys:string[]):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join()!==keys.sort().join())invalid();return v as Record<string,unknown>;}
function number(v:unknown,max=50000):number{if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0||v>max)invalid();return v;}
function id(v:unknown):string{if(typeof v!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v))invalid();return v;}
function at(v:unknown):string{if(typeof v!=='string'||!Number.isFinite(Date.parse(v))||new Date(v).toISOString()!==v)invalid();return v;}
export function parseEvidenceApprovalState(v:unknown):EvidenceApprovalState {
 if(!v||typeof v!=='object'||Array.isArray(v))invalid();const r=object(v,Object.hasOwn(v,'response')?['request','status','response']:['request','status']);
 try{
  const request=parseApprovalRequest(r.request),response=r.response===undefined?undefined:parseApprovalResponse(r.response),status=r.status as EvidenceApprovalState['status'];
  if(!['pending','dispatching','delivery_unknown','applied','rejected','expired','closed'].includes(status)||response&&(!sameApprovalScope(request.scope,response.scope)||response.expectedRevision!==request.revision)||status==='pending'&&response||['dispatching','delivery_unknown','applied','rejected'].includes(status)&&!response)invalid();
  return {request,status,...(response?{response}:{})};
 }catch{invalid();}
}
export function parseApprovalEvidenceRecord(v:unknown):ApprovalEvidenceRecord {
 const r=object(v,['seq','event','occurredAt','state','outbox']),seq=number(r.seq);if(!seq)invalid();
 const event=String(r.event);if(typeof r.event!=='string'||!['registered','expired','response_received','closed','delivery_claimed','stop_claimed','delivery_state'].includes(event)&&!/^receipt:(unknown|native_accepted|native_rejected|stop_confirmed):[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event))invalid();
 if(!Array.isArray(r.outbox)||r.outbox.length>2)invalid();const ids=new Set<string>(),kinds=new Set<string>();
 const outbox=r.outbox.map(value=>{const e=object(value,['effectId','kind','status']),effectId=id(e.effectId),kind=e.kind as EvidenceOutbox['kind'],status=e.status as EvidenceOutbox['status'];if(!['deliver','stop'].includes(kind)||!['pending','claimed','done','unknown','cancelled'].includes(status)||ids.has(effectId)||kinds.has(kind))invalid();ids.add(effectId);kinds.add(kind);return{effectId,kind,status};});
 return{seq,event,occurredAt:number(r.occurredAt,8640000000000000),state:parseEvidenceApprovalState(r.state),outbox};
}
export function parseApprovalEvidenceSeal(v:unknown):ApprovalEvidenceSeal {
 const r=object(v,['protocolVersion','scope','sealId','finalSeq','interactionCount','sealedAt']);if(r.protocolVersion!==1)invalid();
 const finalSeq=number(r.finalSeq),interactionCount=number(r.interactionCount,finalSeq);return{protocolVersion:1,scope:parseHostScope(r.scope),sealId:id(r.sealId),finalSeq,interactionCount,sealedAt:at(r.sealedAt)};
}
/** Only the Bridge's exact plain-message shape may omit content from critical evidence. */
export function isPlainAgentMessage(event:Record<string,unknown>):boolean{return event.type==='agent.message'&&typeof event.text==='string'&&Object.keys(event).sort().join()==='text,type';}
export function parseControlEvidenceRecord(v:unknown):ControlEvidenceRecord {
 const r=object(v,['seq','eventType','kind','event']),seq=number(r.seq,10000);if(!seq||typeof r.eventType!=='string'||!r.eventType||r.eventType.length>128)invalid();
 if(r.kind==='message'){if(r.eventType!=='agent.message'||r.event!==null)invalid();return{seq,eventType:r.eventType,kind:'message',event:null};}
 if(r.kind!=='critical'||!r.event||typeof r.event!=='object'||Array.isArray(r.event))invalid();const event=r.event as Record<string,unknown>;
 if(event.type!==r.eventType||Object.hasOwn(event,'seq')||isPlainAgentMessage(event))invalid();
 return{seq,eventType:r.eventType,kind:'critical',event};
}
export function parseExecutionEvidenceManifest(v:unknown):ExecutionEvidenceManifest {
 const r=object(v,['protocolVersion','scope','evidenceId','sealId','finalSeq','approvals','sealedAt']);if(r.protocolVersion!==1)invalid();const scope=parseHostScope(r.scope),approvals=parseApprovalEvidenceSeal(r.approvals),finalSeq=number(r.finalSeq,10000),sealedAt=at(r.sealedAt);if(!finalSeq||!sameHostScope(scope,approvals.scope)||sealedAt<approvals.sealedAt)invalid();
 return{protocolVersion:1,scope,evidenceId:id(r.evidenceId),sealId:id(r.sealId),finalSeq,approvals,sealedAt};
}
function page<T>(v:unknown,parse:(v:unknown)=>T&{seq:number},max:number):{protocolVersion:1;scope:HostScope;afterSeq:number;nextSeq:number;lastSeq:number;records:T[]}{
 const r=object(v,['protocolVersion','scope','afterSeq','nextSeq','lastSeq','records']);if(r.protocolVersion!==1||!Array.isArray(r.records)||r.records.length>64)invalid();
 const scope=parseHostScope(r.scope),afterSeq=number(r.afterSeq,max),nextSeq=number(r.nextSeq,max),lastSeq=number(r.lastSeq,max),records=r.records.map(parse);
 if(nextSeq!==afterSeq+records.length||nextSeq>lastSeq||!records.length&&nextSeq!==lastSeq||records.some((x,i)=>x.seq!==afterSeq+i+1))invalid();
 return {protocolVersion:1,scope,afterSeq,nextSeq,lastSeq,records};
}
export const parseControlEvidencePage=(v:unknown):ControlEvidencePage=>page(v,parseControlEvidenceRecord,10000);
export function parseApprovalEvidencePage(v:unknown):ApprovalEvidencePage {const p=page(v,parseApprovalEvidenceRecord,50000);if(p.records.some(r=>!sameHostScope(r.state.request.scope,p.scope)))invalid();return p;}
export interface ExecutionEvidenceReceipt {protocolVersion:1;scope:HostScope;evidenceId:string;controlThroughSeq:number;approvalThroughSeq:number}
export function parseExecutionEvidenceReceipt(v:unknown):ExecutionEvidenceReceipt {
 const r=object(v,['protocolVersion','scope','evidenceId','controlThroughSeq','approvalThroughSeq']);if(r.protocolVersion!==1)invalid();return{protocolVersion:1,scope:parseHostScope(r.scope),evidenceId:id(r.evidenceId),controlThroughSeq:number(r.controlThroughSeq,10000),approvalThroughSeq:number(r.approvalThroughSeq)};
}

export interface ExecutionEvidenceSnapshot {protocolVersion:1;scope:HostScope;manifest:ExecutionEvidenceManifest|null;seal:HostSeal|null;controlThrough:number;approvalThrough:number;state:'waiting'|'collecting'|'complete'|'unsupported'|'conflict';error:null|'source_unavailable'|'evidence_conflict'}
export interface ExecutionEvidenceTransfer {snapshot:ExecutionEvidenceSnapshot;kind:'control'|'approval';page:ControlEvidencePage|ApprovalEvidencePage|null}
export function parseExecutionEvidenceSnapshot(v:unknown):ExecutionEvidenceSnapshot {
 const r=object(v,['protocolVersion','scope','manifest','seal','controlThrough','approvalThrough','state','error']);if(r.protocolVersion!==1)invalid();
 const scope=parseHostScope(r.scope),manifest=r.manifest===null?null:parseExecutionEvidenceManifest(r.manifest),seal=r.seal===null?null:parseHostSeal(r.seal),controlThrough=number(r.controlThrough,10000),approvalThrough=number(r.approvalThrough),state=r.state as ExecutionEvidenceSnapshot['state'],error=r.error as ExecutionEvidenceSnapshot['error'];
 if(!['waiting','collecting','complete','unsupported','conflict'].includes(state)||![null,'source_unavailable','evidence_conflict'].includes(error)||!!manifest!==!!seal||!manifest&&(controlThrough!==0||approvalThrough!==0||state==='complete'||state==='collecting')||manifest&&(!sameHostScope(scope,manifest.scope)||!sameHostScope(scope,seal!.scope)||manifest.sealId!==seal!.sealId||manifest.finalSeq!==seal!.finalSeq||controlThrough>manifest.finalSeq||approvalThrough>manifest.approvals.finalSeq||['waiting','unsupported'].includes(state)||state==='complete'&&(controlThrough!==manifest.finalSeq||approvalThrough!==manifest.approvals.finalSeq)))invalid();
 return{protocolVersion:1,scope,manifest,seal,controlThrough,approvalThrough,state,error};
}
export function parseExecutionEvidenceTransfer(v:unknown):ExecutionEvidenceTransfer {
 const r=object(v,['snapshot','kind','page']),snapshot=parseExecutionEvidenceSnapshot(r.snapshot);if(r.kind!=='control'&&r.kind!=='approval')invalid();const kind=r.kind,page=r.page===null?null:kind==='control'?parseControlEvidencePage(r.page):parseApprovalEvidencePage(r.page);
 if(!!page!==!!snapshot.manifest||page&&(!sameHostScope(snapshot.scope,page.scope)||page.lastSeq!==(kind==='control'?snapshot.controlThrough:snapshot.approvalThrough)))invalid();return{snapshot,kind,page};
}
export interface ExecutionEvidenceAssessment {ruleVersion:1;evidenceId:string;sealId:string;state:'verified'|'unknown'|'conflict';reason:string;checkedAt:string;approvalCount:number;missingRecords:number}
export interface ExecutionEvidenceSummary {state:'collecting'|'unsupported'|'verified'|'unknown'|'conflict';controlReceived:number;controlTotal:number|null;approvalReceived:number;approvalTotal:number|null;pendingAck:boolean;error:string|null;assessment:ExecutionEvidenceAssessment|null}
