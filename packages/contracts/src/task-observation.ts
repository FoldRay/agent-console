import type { ObservedSession } from './observation.ts';
export const TASK_OBSERVATION_PROTOCOL = 'fleet-task-observation.v1';
export const TASK_OBSERVATION_MAX_BYTES = 1_048_576;
export const observationDiagnostics = ['native_live_observation_unavailable','observation_command_prefix_unsupported','observation_cancelled','observation_root_changed','observation_scope_invalid','observation_output_limit','observation_schema_unsupported','observation_identity_unavailable','observation_duplicate_session','observation_timeout','observation_source_unavailable','observation_endpoint_invalid','observation_endpoint_changed','observation_endpoint_unsupported','observation_endpoint_unavailable','observation_unexpected_request','capacity_exceeded'] as const;
export type ObservationDiagnostic = typeof observationDiagnostics[number];
export type ObservationProvider = 'claude' | 'codex';
export interface PublishedObservationGrant { registrationId:string;providerId:ObservationProvider;revision:number;enabled:boolean;workspaceIds:string[];includeTitles:boolean }
export type PublishedSession = Omit<ObservedSession,'name'> & {name:string|null};
export type PublishedObservationSample = {registrationId:string;grantRevision:number;sampleSeq:number;capturedAt:string} & (
  {health:'ok';diagnostic:null;sessions:PublishedSession[]} | {health:'error'|'unsupported';diagnostic:ObservationDiagnostic}
);
export type TaskObservationFrame = {epoch:string;seq:number} & (
  {type:'grants';grants:PublishedObservationGrant[]} | {type:'snapshot';sample:PublishedObservationSample} | {type:'heartbeat'}
);
export type TaskObservationServerFrame = {type:'welcome';epoch:string;heartbeatMs:number;timeoutMs:number} | {type:'ack';epoch:string;seq:number};
export class TaskObservationProtocolError extends Error {constructor(){super('invalid_observation_frame');}}
const invalid=():never=>{throw new TaskObservationProtocolError();};
function record(value:unknown,keys:string):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join()!==keys)invalid();return value as Record<string,unknown>;}
function integer(v:unknown,min=1,max=Number.MAX_SAFE_INTEGER):number {if(typeof v!=='number'||!Number.isSafeInteger(v)||v<min||v>max)invalid();return v as number;}
export function observationId(v:unknown,max=128):string {if(typeof v!=='string'||v.length>max||!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v))invalid();return v as string;}
function timestamp(v:unknown):string {if(typeof v!=='string'||!Number.isFinite(Date.parse(v))||new Date(v).toISOString()!==v)invalid();return v as string;}
function enumeration<T extends string|null>(v:unknown,values:readonly T[]):T{if(!values.includes(v as T))invalid();return v as T;}
export function parsePublishedGrant(value:unknown):PublishedObservationGrant {
  const v=record(value,'enabled,includeTitles,providerId,registrationId,revision,workspaceIds');
  if(typeof v.enabled!=='boolean'||typeof v.includeTitles!=='boolean'||!Array.isArray(v.workspaceIds)||v.workspaceIds.length>64||new Set(v.workspaceIds).size!==v.workspaceIds.length)invalid();
  const workspaceIds=(v.workspaceIds as unknown[]).map(id=>observationId(id)).sort();
  if(v.enabled?workspaceIds.length===0:workspaceIds.length!==0||v.includeTitles!==false)invalid();
  return{registrationId:observationId(v.registrationId),providerId:enumeration(v.providerId,['claude','codex']),revision:integer(v.revision),enabled:v.enabled as boolean,workspaceIds,includeTitles:v.includeTitles as boolean};
}
function session(value:unknown):PublishedSession {
  const v=record(value,'kind,lastActivityAt,name,nativeSessionId,processState,sourceSessionId,startedAt,state,turnState,workspaceId');
  const kind=enumeration(v.kind,['interactive','background']);
  const sourceSessionId=observationId(v.sourceSessionId,160);
  if(!sourceSessionId.startsWith(kind+':'))invalid();
  observationId(sourceSessionId.slice(kind.length+1));
  if(v.name!==null&&(typeof v.name!=='string'||!v.name.trim()||Array.from(v.name).length>160||/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v.name)))invalid();
  if(v.lastActivityAt!==null)invalid();
  return{sourceSessionId,nativeSessionId:v.nativeSessionId===null?null:observationId(v.nativeSessionId),workspaceId:observationId(v.workspaceId),name:v.name as string|null,kind,
    state:enumeration(v.state,['running','working','awaiting_approval','waiting_user','idle','completed','failed','stopped','unknown']),
    processState:enumeration(v.processState,['busy','waiting','idle',null]),turnState:enumeration(v.turnState,['working','blocked','done','failed','stopped',null]),startedAt:timestamp(v.startedAt),lastActivityAt:null};
}
export function parsePublishedSample(value:unknown):PublishedObservationSample {
  const health=(value as {health?:unknown}|null)?.health;
  const v=record(value,health==='ok'?'capturedAt,diagnostic,grantRevision,health,registrationId,sampleSeq,sessions':'capturedAt,diagnostic,grantRevision,health,registrationId,sampleSeq');
  const base={registrationId:observationId(v.registrationId),grantRevision:integer(v.grantRevision),sampleSeq:integer(v.sampleSeq),capturedAt:timestamp(v.capturedAt)};
  if(health==='ok'){
    if(v.diagnostic!==null||!Array.isArray(v.sessions)||v.sessions.length>1000)invalid();
    const sessions=(v.sessions as unknown[]).map(session);if(new Set(sessions.map(s=>s.sourceSessionId)).size!==sessions.length)invalid();
    return{...base,health,diagnostic:null,sessions:sessions.sort((a,b)=>a.sourceSessionId.localeCompare(b.sourceSessionId))};
  }
  return{...base,health:enumeration(health,['error','unsupported']),diagnostic:enumeration(v.diagnostic,observationDiagnostics)};
}
export function parseTaskObservationFrame(value:unknown):TaskObservationFrame {
  const type=(value as {type?:unknown}|null)?.type;
  const v=record(value,type==='grants'?'epoch,grants,seq,type':type==='snapshot'?'epoch,sample,seq,type':'epoch,seq,type');
  const base={epoch:observationId(v.epoch),seq:integer(v.seq)};
  if(type==='grants'){
    if(!Array.isArray(v.grants)||v.grants.length>64)invalid();const grants=(v.grants as unknown[]).map(parsePublishedGrant);
    if(new Set(grants.map(g=>g.registrationId)).size!==grants.length)invalid();return{...base,type,grants:grants.sort((a,b)=>a.registrationId.localeCompare(b.registrationId))};
  }
  if(type==='snapshot')return{...base,type,sample:parsePublishedSample(v.sample)};
  if(type==='heartbeat')return{...base,type};return invalid();
}
export function parseTaskObservationServerFrame(value:unknown):TaskObservationServerFrame {
  const type=(value as {type?:unknown}|null)?.type;
  const v=record(value,type==='welcome'?'epoch,heartbeatMs,timeoutMs,type':'epoch,seq,type');const epoch=observationId(v.epoch);
  if(type==='ack')return{type,epoch,seq:integer(v.seq)};
  if(type==='welcome'){const heartbeatMs=integer(v.heartbeatMs,10,300_000),timeoutMs=integer(v.timeoutMs,20,600_000);if(timeoutMs<=heartbeatMs)invalid();return{type,epoch,heartbeatMs,timeoutMs};}
  return invalid();
}

export interface ObservationSourceView {
  registrationId:string;providerId:ObservationProvider;revision:number;enabled:boolean;
  health:'pending'|'ok'|'error'|'unsupported';diagnostic:string|null;capturedAt:string|null;receivedAt:string|null;lastSuccessAt:string|null;
}
export interface ObservedTaskItem {
  id:string;deviceId:string;registrationId:string;providerId:ObservationProvider;workspaceId:string;
  conversation?: ObservedConversation;
  titleStatus?:'shared'|'not_shared'|'unavailable';
  name:string;kind:PublishedSession['kind'];state:PublishedSession['state'];processState:PublishedSession['processState'];turnState:PublishedSession['turnState'];
  startedAt:string;lastActivityAt:null;capturedAt:string;lastSeenAt:string;observedAt:string|null;present:boolean;
  observation:'current'|'stale'|'offline'|'unavailable'|'not_observed';sourceHealth:ObservationSourceView['health'];
}
export interface ObservedConversation {
  title: string | null;
  latestRequest: string | null;
  requestStatus: 'available' | 'empty' | 'no_text' | 'unavailable';
}
export interface LocalConversationRef {
  origin:string; teamId:string; ownerSubject:string; deviceId:string; registrationId:string;
  grantRevision:number; workspaceId:string; providerId:ObservationProvider; nativeSessionId:string; startedAt:string;
}
export interface LocalConversationReader {
  authorized(ref:LocalConversationRef):boolean;
  read(ref:LocalConversationRef):Promise<ObservedConversation | undefined>;
}
export interface ObservedTaskPage {deviceId:string;serverTime:string;online:boolean;staleAfterMs:20000;sources:ObservationSourceView[];items:ObservedTaskItem[];total:number;page:number;pageSize:number}
export interface ObservedTaskDetail {item:ObservedTaskItem;nativeSessionId:string|null;history:{state:PublishedSession['state'];present:boolean;receivedAt:string}[]}
