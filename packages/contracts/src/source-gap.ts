import {parseHostScope,sameHostScope} from './host-control.ts';
import type {HostScope} from './host-control.ts';
import {parseObservationSource} from './observation-source.ts';
import type {ObservationSource} from './observation-source.ts';
import {parseSourceRecheck} from './source-recheck.ts';
import type {SourceRecheck} from './source-recheck.ts';
import type {SequenceRange} from './observation-window.ts';
export interface SourceGapReport {
  protocolVersion:1; scope:HostScope; reportSeq:number; gapId:string; revision:number;
  kind:'sequence'|'native_stream'; state:'open'|'repairing'|'unrecoverable'|'resolved';
  detectedAt:string; updatedAt:string; ranges:SequenceRange[]|null;
  source:ObservationSource; recheck:SourceRecheck|null;
}
export interface SourceGapPage {protocolVersion:1;scope:HostScope;afterSeq:number;nextSeq:number;lastSeq:number;reports:SourceGapReport[]}
export interface SourceGapReceipt {protocolVersion:1;scope:HostScope;receivedThroughSeq:number}
const integer=(n:unknown,min=0,max=Number.MAX_SAFE_INTEGER):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=min&&n<=max;
const object=(v:unknown,keys:string[])=>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join()!==keys.sort().join())throw Error('invalid_source_gap');};
const scopeOf=(value:unknown):HostScope=>{try{return parseHostScope(value);}catch{throw Error('invalid_source_gap');}};
const timestamp=(v:unknown)=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export function parseSourceGapReport(value:unknown):SourceGapReport {
 object(value,['protocolVersion','scope','reportSeq','gapId','revision','kind','state','detectedAt','updatedAt','ranges','source','recheck']);const v=value as SourceGapReport;
 if(v.protocolVersion!==1||!integer(v.reportSeq,1)||!integer(v.revision,1,v.reportSeq)||typeof v.gapId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v.gapId)||!['sequence','native_stream'].includes(v.kind)||!['open','repairing','unrecoverable','resolved'].includes(v.state)||!timestamp(v.detectedAt)||!timestamp(v.updatedAt)||v.updatedAt<v.detectedAt)throw Error('invalid_source_gap');
 let scope:HostScope,source:ObservationSource,recheck:SourceRecheck|null;
 try{scope=parseHostScope(v.scope);source=parseObservationSource(v.source);recheck=v.recheck===null?null:parseSourceRecheck(v.recheck);}catch{throw Error('invalid_source_gap');}
 if(!sameHostScope(scope,source.scope)||recheck&&!sameHostScope(scope,recheck.scope))throw Error('event_scope_mismatch');
 let ranges:SequenceRange[]|null=null;
 if(v.kind==='native_stream'){if(v.ranges!==null||!source.loss||v.state==='resolved')throw Error('invalid_source_gap');}
 else {
  if(!Array.isArray(v.ranges)||v.ranges.length>5000||(v.state==='resolved')!==(v.ranges.length===0))throw Error('invalid_source_gap');
  ranges=[];let end=-1;
  for(const range of v.ranges){if(!Array.isArray(range)||range.length!==2||!integer(range[0],1)||!integer(range[1],range[0],source.scannedThroughSeq)||range[0]<=end+1)throw Error('invalid_source_gap');ranges.push([range[0],range[1]]);end=range[1];}
 }
 return {protocolVersion:1,scope,reportSeq:v.reportSeq,gapId:v.gapId,revision:v.revision,kind:v.kind,state:v.state,detectedAt:v.detectedAt,updatedAt:v.updatedAt,ranges,source,recheck};
}
export function parseSourceGapPage(value:unknown):SourceGapPage {
 object(value,['protocolVersion','scope','afterSeq','nextSeq','lastSeq','reports']);const v=value as SourceGapPage;
 if(v.protocolVersion!==1||!integer(v.afterSeq)||!integer(v.nextSeq,v.afterSeq)||!integer(v.lastSeq,v.nextSeq)||!Array.isArray(v.reports)||v.reports.length>4||v.nextSeq!==v.afterSeq+v.reports.length||!v.reports.length&&v.nextSeq!==v.lastSeq)throw Error('invalid_source_gap');
 const scope=scopeOf(v.scope),reports=v.reports.map(parseSourceGapReport);
 for(let i=0;i<reports.length;i++)if(reports[i]!.reportSeq!==v.afterSeq+i+1||!sameHostScope(reports[i]!.scope,scope))throw Error('source_gap_conflict');
 return {protocolVersion:1,scope,afterSeq:v.afterSeq,nextSeq:v.nextSeq,lastSeq:v.lastSeq,reports};
}
export function parseSourceGapReceipt(value:unknown):SourceGapReceipt {
 object(value,['protocolVersion','scope','receivedThroughSeq']);const v=value as SourceGapReceipt;
 if(v.protocolVersion!==1||!integer(v.receivedThroughSeq))throw Error('invalid_source_gap');
 return {protocolVersion:1,scope:scopeOf(v.scope),receivedThroughSeq:v.receivedThroughSeq};
}
export interface SourceGapSummary {receivedReports:number;knownReports:number;pendingAck:boolean;error:null|'source_unavailable'|'source_gap_conflict'}
export interface SourceGapHistoryPage {items:SourceGapReport[];nextAfterSeq:number|null}
