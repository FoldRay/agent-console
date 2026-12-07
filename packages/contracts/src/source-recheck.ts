import {parseHostScope} from './host-control.ts';
import type {HostScope} from './host-control.ts';
/** A source scan is separate from task execution, artifact completion and audit completeness. */
export interface SourceRecheck {
  protocolVersion:1;requestId:string;scope:HostScope;
  state:'queued'|'reading'|'completed'|'failed';
  requestedAt:number;deadline:number;nextRetryAt:number;failures:number;
  scannedThroughSeq:number;sourceThroughSeq:number|null;receivedThroughSeq:number;
  diagnostic:null|'source_unavailable'|'observation_conflict'|'records_missing'|'native_impact_unknown';
  finishedAt:number|null;
}

export function parseSourceRecheck(value:unknown):SourceRecheck {
 const v=value as SourceRecheck,keys=['protocolVersion','requestId','scope','state','requestedAt','deadline','nextRetryAt','failures','scannedThroughSeq','sourceThroughSeq','receivedThroughSeq','diagnostic','finishedAt'];
 const integer=(n:unknown,max=8640000000000000)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=max;
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k))||v.protocolVersion!==1||typeof v.requestId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v.requestId)||!['queued','reading','completed','failed'].includes(v.state)||![v.requestedAt,v.deadline,v.nextRetryAt].every(n=>integer(n))||v.deadline!==v.requestedAt+600000||!integer(v.failures,6)||!integer(v.scannedThroughSeq,10000)||!integer(v.receivedThroughSeq,10000)||v.sourceThroughSeq!==null&&(!integer(v.sourceThroughSeq,10000)||v.scannedThroughSeq>v.sourceThroughSeq||v.receivedThroughSeq>v.sourceThroughSeq)||![null,'source_unavailable','observation_conflict','records_missing','native_impact_unknown'].includes(v.diagnostic)||v.finishedAt!==null&&(!integer(v.finishedAt)||v.finishedAt<v.requestedAt)||(['completed','failed'].includes(v.state)!==(v.finishedAt!==null))||v.state==='completed'&&(v.sourceThroughSeq===null||v.scannedThroughSeq!==v.sourceThroughSeq))throw Error('invalid_source_recheck');
 return {...v,scope:parseHostScope(v.scope)};
}

export interface ObservationRecheck {
 requestId:string;runId:string;taskId:string;attemptId:string;actorId:string;
 state:'queued'|'collecting'|'completed'|'failed';requestedAt:number;deadline:number;nextPollAt:number;
 node:SourceRecheck|null;finishedAt:number|null;error:string|null;
}
