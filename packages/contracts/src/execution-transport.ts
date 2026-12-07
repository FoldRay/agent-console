import {parseExecutionCatalog} from './execution-link.ts';
import type {ExecutionCatalogAgent} from './execution-link.ts';
export const EXECUTION_ACK_FRESH_MS=20000;
export const executionTransportStates=['unpaired','disabled','connecting','online','reconnecting','authorization_required','stopped'] as const;
export const executionTransportDiagnostics=['credential_expired','connection_failed','connection_lost','ack_timeout','protocol_rejected','authorization_rejected','execution_local_unavailable'] as const;
export interface ExecutionTransportStatus {
 scope:'execution_transport';state:typeof executionTransportStates[number];diagnostic:typeof executionTransportDiagnostics[number]|null;
 lastAckAt:string|null;retryAt:string|null;catalogAcknowledged:boolean;acknowledgedAgents:ExecutionCatalogAgent[];
}
/** Diagnostic projection only: no unknown fields, URLs, credentials or native command details. */
export function readExecutionTransport(value:unknown):ExecutionTransportStatus|null{
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const v=value as Record<string,unknown>;
 const time=(t:unknown)=>t===null||typeof t==='string'&&Number.isFinite(Date.parse(t))&&new Date(t).toISOString()===t;
 if(v.scope!=='execution_transport'||!executionTransportStates.includes(v.state as never)||v.diagnostic!==null&&!executionTransportDiagnostics.includes(v.diagnostic as never)||!time(v.lastAckAt)||!time(v.retryAt)||typeof v.catalogAcknowledged!=='boolean'||!Array.isArray(v.acknowledgedAgents)||v.acknowledgedAgents.length>64)return null;
 if(v.catalogAcknowledged&&(v.state!=='online'||v.lastAckAt===null)||!v.catalogAcknowledged&&v.acknowledgedAgents.length)return null;
 try{
  const agents=v.acknowledgedAgents.map(a=>{if(!a||typeof a!=='object'||Array.isArray(a))throw Error();return{registrationId:a.registrationId,agentRevision:a.agentRevision,grantRevision:a.grantRevision,kind:a.kind,version:a.version,workspaceIds:a.workspaceIds,...(a.toolProfile!==undefined?{toolProfile:a.toolProfile}:{})};});
  const parsed=parseExecutionCatalog({agents,capabilities:{sessionRecovery:1,toolProfiles:1},lifecycle:{instanceId:'diagnostic',phase:'running',active:0}});
  return{scope:'execution_transport',state:v.state as ExecutionTransportStatus['state'],diagnostic:v.diagnostic as ExecutionTransportStatus['diagnostic'],lastAckAt:v.lastAckAt as string|null,retryAt:v.retryAt as string|null,catalogAcknowledged:v.catalogAcknowledged,acknowledgedAgents:parsed.agents};
 }catch{return null;}
}
