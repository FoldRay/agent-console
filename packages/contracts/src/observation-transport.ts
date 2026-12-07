export const observationTransportStates=['unpaired','disabled','connecting','online','reconnecting','authorization_required','stopped'] as const;
export const observationTransportDiagnostics=['credential_expired','connection_failed','connection_lost','ack_timeout','protocol_rejected','authorization_rejected','local_observation_unavailable'] as const;
export interface ObservationTransportStatus {
  scope:'independent_observation';
  state:typeof observationTransportStates[number];
  diagnostic:typeof observationTransportDiagnostics[number]|null;
  lastAckAt:string|null;
  retryAt:string|null;
  publishedSources:number;
}
/** Whitelist projection for local diagnostics; never echo unknown daemon fields. */
export function readObservationTransport(value:unknown):ObservationTransportStatus|null{
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const v=value as Record<string,unknown>;
  const time=(t:unknown)=>t===null||typeof t==='string'&&Number.isFinite(Date.parse(t))&&new Date(t).toISOString()===t;
  if(v.scope!=='independent_observation'||!observationTransportStates.includes(v.state as never)||v.diagnostic!==null&&!observationTransportDiagnostics.includes(v.diagnostic as never)||!time(v.lastAckAt)||!time(v.retryAt)||typeof v.publishedSources!=='number'||!Number.isSafeInteger(v.publishedSources)||v.publishedSources<0||v.publishedSources>64)return null;
  return{scope:v.scope,state:v.state as ObservationTransportStatus['state'],diagnostic:v.diagnostic as ObservationTransportStatus['diagnostic'],lastAckAt:v.lastAckAt as string|null,retryAt:v.retryAt as string|null,publishedSources:v.publishedSources};
}
