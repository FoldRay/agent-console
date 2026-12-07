import {parseObservationLoss} from './observation-loss.ts';
import type {ObservationLoss} from './observation-loss.ts';
import {parseHostScope,sameHostScope} from './host-control.ts';
import {parseObservationStopReceipt} from './observation-stop.ts';
import type {HostScope} from './host-control.ts';
import type {ObservationStopReceipt} from './observation-stop.ts';
export interface ObservationSource {
  protocolVersion:1;scope:HostScope;scannedThroughSeq:number;loss?:ObservationLoss;
  repair:null|{policyVersion:1;phase:'waiting'|'reading'|'resolved'|'exhausted';startedAt:number;deadline:number;attempts:number;nextRetryAt:number;afterSeq:number;targetSeq:number;lastError:null|'source_unavailable'};
  stop:null|{stopId:string;scope:HostScope;reason:'observation_failure';requestedAt:string;attempts:number;nextAttemptAt:number;receipt:ObservationStopReceipt|null};
}
export interface ObservationSourceSnapshot {revision:number;receivedAt:string;updatedAt:string;source:ObservationSource}
const object=(v:unknown,keys:string[])=>{
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k)))throw Error('invalid_observation_source');
};
const number=(v:unknown,max=Number.MAX_SAFE_INTEGER)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=max;
export function parseObservationSource(value:unknown):ObservationSource {
  object(value,['protocolVersion','scope','scannedThroughSeq','repair','stop',...(value&&typeof value==='object'&&Object.hasOwn(value,'loss')?['loss']:[])]);const v=value as ObservationSource,scope=parseHostScope(v.scope);
  if(v.protocolVersion!==1||!number(v.scannedThroughSeq,10000))throw Error('invalid_observation_source');
  if(v.repair!==null){
    const r=v.repair;object(r,['policyVersion','phase','startedAt','deadline','attempts','nextRetryAt','afterSeq','targetSeq','lastError']);
    if(r.policyVersion!==1||!['waiting','reading','resolved','exhausted'].includes(r.phase)||
      ![r.startedAt,r.deadline,r.nextRetryAt].every(n=>number(n)&&n<=8640000000000000)||r.deadline<r.startedAt||!number(r.attempts,6)||!number(r.afterSeq,10000)||!number(r.targetSeq,v.scannedThroughSeq)||
      r.lastError!==null&&r.lastError!=='source_unavailable')throw Error('invalid_observation_source');
  }
  if(v.stop!==null){
    const s=v.stop;object(s,['stopId','scope','reason','requestedAt','attempts','nextAttemptAt','receipt']);
    if(!sameHostScope(parseHostScope(s.scope),scope)||typeof s.stopId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s.stopId)||s.reason!=='observation_failure'||typeof s.requestedAt!=='string'||!Number.isFinite(Date.parse(s.requestedAt))||new Date(s.requestedAt).toISOString()!==s.requestedAt||!number(s.attempts,6)||!number(s.nextAttemptAt))throw Error('invalid_observation_source');
    if(s.receipt!==null){const receipt=parseObservationStopReceipt(s.receipt);if(!sameHostScope(receipt.scope,scope)||receipt.stopId!==s.stopId)throw Error('event_scope_mismatch');}
  }
  const loss=Object.hasOwn(v,'loss')?parseObservationLoss(v.loss):undefined;
  if(loss&&!sameHostScope(loss.scope,scope))throw Error('event_scope_mismatch');
  // Construct in stable field order so repeated metadata does not create revisions.
  return {protocolVersion:1,scope,...(loss?{loss}:{}),scannedThroughSeq:v.scannedThroughSeq,repair:v.repair?{
    policyVersion:1,phase:v.repair.phase,startedAt:v.repair.startedAt,deadline:v.repair.deadline,attempts:v.repair.attempts,nextRetryAt:v.repair.nextRetryAt,afterSeq:v.repair.afterSeq,targetSeq:v.repair.targetSeq,lastError:v.repair.lastError}:null,
    stop:v.stop?{stopId:v.stop.stopId,scope,reason:'observation_failure',requestedAt:v.stop.requestedAt,attempts:v.stop.attempts,nextAttemptAt:v.stop.nextAttemptAt,receipt:v.stop.receipt?parseObservationStopReceipt(v.stop.receipt):null}:null};
}
