import {parseHostScope,sameHostScope} from './host-control.ts';
import type {HostScope} from './host-control.ts';
export interface ExecutionHistoryRelease {protocolVersion:1;scope:HostScope;sealId:string;evidenceId:string;finalSeq:number;approvalThroughSeq:number;gapThroughSeq:number}
export interface ExecutionHistoryStatus {scope:HostScope;state:'pending'|'released';requestedAt:number;releasedAt:number|null;error:string|null}
export function parseExecutionHistoryRelease(value:unknown):ExecutionHistoryRelease {
 const v=value as ExecutionHistoryRelease;
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join()!=='approvalThroughSeq,evidenceId,finalSeq,gapThroughSeq,protocolVersion,scope,sealId'||v.protocolVersion!==1)throw Error('invalid_history_release');
 const id=(s:unknown)=>typeof s==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s);
 if(!id(v.sealId)||!id(v.evidenceId)||!Number.isSafeInteger(v.finalSeq)||v.finalSeq<1||v.finalSeq>10000||!Number.isSafeInteger(v.approvalThroughSeq)||v.approvalThroughSeq<0||v.approvalThroughSeq>50000||!Number.isSafeInteger(v.gapThroughSeq)||v.gapThroughSeq<0)throw Error('invalid_history_release');
 return {...v,scope:parseHostScope(v.scope)};
}
export function parseExecutionHistoryStatus(value:unknown,scope:HostScope):ExecutionHistoryStatus {
 const v=value as ExecutionHistoryStatus;
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join()!=='error,releasedAt,requestedAt,scope,state'||!sameHostScope(parseHostScope(v.scope),scope)||!['pending','released'].includes(v.state)||!Number.isSafeInteger(v.requestedAt)||v.requestedAt<0||v.releasedAt!==null&&(!Number.isSafeInteger(v.releasedAt)||v.releasedAt<v.requestedAt)||(v.state==='released')!==(v.releasedAt!==null)||v.error!==null&&(typeof v.error!=='string'||!/^[a-z_]{1,80}$/.test(v.error)))throw Error('invalid_history_release_receipt');
 return {...v,scope:parseHostScope(v.scope)};
}
