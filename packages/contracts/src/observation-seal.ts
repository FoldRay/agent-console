import { parseHostScope,sameHostScope } from './host-control.ts';
import {parseObservationLoss} from './observation-loss.ts';
import type {ObservationLoss} from './observation-loss.ts';
import type { HostScope } from './host-control.ts';

interface SealBoundary {
  sealId:string;scope:HostScope;finalSeq:number;exitSeq:number;sealedAt:string;coverage:'mapped_events_only';
}
/** A failed mapping stream may be sealed without claiming complete native output or business evidence. */
export type HostSeal = SealBoundary & ({protocolVersion:1}|{protocolVersion:2;outcome:'failed';stoppedAt:string;loss:ObservationLoss|null});
export interface ObservationSealReceipt { seal: HostSeal; receivedAt: string; verifiedAt: string | null }
export function parseHostSeal(value: unknown): HostSeal {
  const v=value as HostSeal;
  const keys=['protocolVersion','sealId','scope','finalSeq','exitSeq','sealedAt','coverage',...(v?.protocolVersion===2?['outcome','stoppedAt','loss']:[])];
  const time=(s:unknown):s is string=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s;
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(key=>!Object.hasOwn(v,key))||
    ![1,2].includes(v.protocolVersion)||typeof v.sealId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v.sealId)||
    !Number.isSafeInteger(v.finalSeq)||v.finalSeq<1||v.finalSeq>10000||!Number.isSafeInteger(v.exitSeq)||v.exitSeq<1||v.exitSeq>v.finalSeq||
    v.coverage!=='mapped_events_only'||!time(v.sealedAt))throw Error('invalid_observation_seal');
  let scope:HostScope;try{scope=parseHostScope(v.scope);}catch{throw Error('invalid_observation_seal');}
  const boundary={sealId:v.sealId,scope,finalSeq:v.finalSeq,exitSeq:v.exitSeq,sealedAt:v.sealedAt,coverage:v.coverage};
  if(v.protocolVersion===1)return {protocolVersion:1,...boundary};
  if(v.outcome!=='failed'||!time(v.stoppedAt)||Date.parse(v.stoppedAt)>Date.parse(v.sealedAt))throw Error('invalid_observation_seal');
  const loss=v.loss===null?null:parseObservationLoss(v.loss);
  if(loss&&(!sameHostScope(loss.scope,scope)||Date.parse(loss.detectedAt)>Date.parse(v.sealedAt)))throw Error('invalid_observation_seal');
  return {protocolVersion:2,...boundary,outcome:'failed',stoppedAt:v.stoppedAt,loss};
}

export interface FailedEvidenceReview {
  policyVersion:1;attemptId:string;sealId:string;startedAt:number;deadline:number;nextRetryAt:number;
  phase:'pending'|'exhausted';
  checks:{at:number;sourceRevision:number|null;eventCount:number;receivedThroughSeq:number;mappedSealVerified:boolean;criticalEvidence:'unknown'}[];
}
export type EvidenceClosure={attemptId:string;stoppedAt:string;decidedAt:string;reason:'evidence_unavailable'} &
  ({basis?:'observation_stop';stopId:string}|{basis:'failure_seal';sealId:string});
