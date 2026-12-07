import {parseExecutionRequest} from './execution-call.ts';
import {optionalToolProfile} from './tool-profile.ts';
import type {ToolProfile} from './tool-profile.ts';
import type {ExecutionRequest} from './execution-call.ts';
export const EXECUTION_PROTOCOL='fleet-execution.v1';
export const EXECUTION_MAX_BYTES=2*1024*1024;
export interface ExecutionCatalogAgent {toolProfile?:ToolProfile;registrationId:string;agentRevision:number;grantRevision:number;kind:'codex'|'claude';version:string|null;workspaceIds:string[]}
export interface ExecutionCatalog {capabilities?:{sessionRecovery:1;toolProfiles?:1};agents:ExecutionCatalogAgent[];lifecycle:{instanceId:string;phase:'starting'|'running'|'draining'|'blocked'|'stopped';active:number}}
export type ExecutionServerFrame={type:'welcome';epoch:string}|{type:'ack';epoch:string;seq:number}|{type:'call';epoch:string;id:string;request:ExecutionRequest};
export type ExecutionClientFrame=({type:'catalog';epoch:string;seq:number}&ExecutionCatalog)|{type:'reply';epoch:string;id:string;ok:true;data:unknown}|{type:'reply';epoch:string;id:string;ok:false;error:string};
const invalid=():never=>{throw new Error('invalid_execution_frame');};
function record(value:unknown,keys:string){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join()!==keys)invalid();return value as Record<string,unknown>;}
function id(value:unknown):string{if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))return invalid();return value;}
function integer(value:unknown,min=1):number{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min)return invalid();return value;}
export function parseExecutionCatalog(value:unknown):ExecutionCatalog {
  const capable=!!value&&typeof value==='object'&&Object.hasOwn(value,'capabilities');
  const c=record(value,capable?'agents,capabilities,lifecycle':'agents,lifecycle'),l=record(c.lifecycle,'active,instanceId,phase');
  const profiles=capable&&!!c.capabilities&&typeof c.capabilities==='object'&&Object.hasOwn(c.capabilities,'toolProfiles');
  if(capable){const caps=record(c.capabilities,profiles?'sessionRecovery,toolProfiles':'sessionRecovery');if(caps.sessionRecovery!==1||profiles&&caps.toolProfiles!==1)invalid();}
  if(!Array.isArray(c.agents)||c.agents.length>64||!['starting','running','draining','blocked','stopped'].includes(String(l.phase)))invalid();
  const seen=new Set<string>();
  const agents=(c.agents as unknown[]).map(value=>{const hasProfile=!!value&&typeof value==='object'&&Object.hasOwn(value,'toolProfile');if(hasProfile&&!profiles)invalid();const a=record(value,hasProfile?'agentRevision,grantRevision,kind,registrationId,toolProfile,version,workspaceIds':'agentRevision,grantRevision,kind,registrationId,version,workspaceIds');const registrationId=id(a.registrationId);
    if(seen.has(registrationId)||!['codex','claude'].includes(String(a.kind))||a.version!==null&&(typeof a.version!=='string'||a.version.length>128||/[\x00-\x1f\x7f]/.test(a.version))||!Array.isArray(a.workspaceIds)||!a.workspaceIds.length||a.workspaceIds.length>64)invalid();
    seen.add(registrationId);const workspaceIds=(a.workspaceIds as unknown[]).map(id);if(new Set(workspaceIds).size!==workspaceIds.length)invalid();
    return {...optionalToolProfile(a),registrationId,agentRevision:integer(a.agentRevision),grantRevision:integer(a.grantRevision),kind:a.kind as ExecutionCatalogAgent['kind'],version:a.version as string|null,workspaceIds};
  });
  return {...(capable?{capabilities:{sessionRecovery:1 as const,...(profiles?{toolProfiles:1 as const}:{})}}:{}),agents,lifecycle:{instanceId:id(l.instanceId),phase:l.phase as ExecutionCatalog['lifecycle']['phase'],active:integer(l.active,0)}};
}
export function parseExecutionServerFrame(value:unknown):ExecutionServerFrame {
  const type=(value as {type?:unknown})?.type;
  if(type==='welcome'){const v=record(value,'epoch,type');return {type,epoch:id(v.epoch)};}
  if(type==='ack'){const v=record(value,'epoch,seq,type');return {type,epoch:id(v.epoch),seq:integer(v.seq)};}
  if(type==='call'){const v=record(value,'epoch,id,request,type');return {type,epoch:id(v.epoch),id:id(v.id),request:parseExecutionRequest(v.request)};}
  return invalid();
}
export function parseExecutionClientFrame(value:unknown):ExecutionClientFrame {
  const type=(value as {type?:unknown})?.type;
  if(type==='catalog'){const capable=Object.hasOwn(value as object,'capabilities');const v=record(value,capable?'agents,capabilities,epoch,lifecycle,seq,type':'agents,epoch,lifecycle,seq,type');return {type,epoch:id(v.epoch),seq:integer(v.seq),...parseExecutionCatalog({agents:v.agents,lifecycle:v.lifecycle,...(capable?{capabilities:v.capabilities}:{})})};}
  if(type==='reply'){
    const ok=(value as {ok?:unknown}).ok;const v=record(value,ok===true?'data,epoch,id,ok,type':'epoch,error,id,ok,type');
    if(ok===true)return {type,epoch:id(v.epoch),id:id(v.id),ok,data:v.data};
    if(ok!==false||typeof v.error!=='string'||!/^[a-z_]{1,80}$/.test(v.error))return invalid();
    return {type,epoch:id(v.epoch),id:id(v.id),ok,error:v.error};
  }
  return invalid();
}
