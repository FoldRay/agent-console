import {parseHostScope} from './host-control.ts';
import type {HostScope} from './host-control.ts';
/** Unknown impact before mapping: never invent a missing sequence interval or raw diagnostic text. */
export interface ObservationLoss {
  protocolVersion:1;lossId:string;scope:HostScope;revision:1;detectedAt:string;
  stage:'native_stream';reason:'protocol_or_transport_failure';seqRange:null;impact:'unknown';
}
export function parseObservationLoss(value:unknown):ObservationLoss {
  const v=value as ObservationLoss,keys=['protocolVersion','lossId','scope','revision','detectedAt','stage','reason','seqRange','impact'];
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(key=>!Object.hasOwn(v,key))||
    v.protocolVersion!==1||v.revision!==1||typeof v.lossId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v.lossId)||
    typeof v.detectedAt!=='string'||!Number.isFinite(Date.parse(v.detectedAt))||new Date(v.detectedAt).toISOString()!==v.detectedAt||
    v.stage!=='native_stream'||v.reason!=='protocol_or_transport_failure'||v.seqRange!==null||v.impact!=='unknown')throw Error('invalid_observation_loss');
  return {protocolVersion:1,lossId:v.lossId,scope:parseHostScope(v.scope),revision:1,detectedAt:v.detectedAt,stage:'native_stream',reason:'protocol_or_transport_failure',seqRange:null,impact:'unknown'};
}
