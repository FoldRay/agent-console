import {parseHostScope} from './host-control.ts';
import type {HostScope} from './host-control.ts';
export interface ObservationStopReceipt {
  protocolVersion:1;scope:HostScope;stopId:string;reason:'observation_failure';acceptedAt:string;stoppedAt:string|null;
}
export function parseObservationStopReceipt(value:unknown):ObservationStopReceipt {
  const v=value as ObservationStopReceipt;
  const keys=['protocolVersion','scope','stopId','reason','acceptedAt','stoppedAt'];
  const time=(s:unknown):s is string=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s;
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k))||v.protocolVersion!==1||
    typeof v.stopId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v.stopId)||v.reason!=='observation_failure'||!time(v.acceptedAt)||
    v.stoppedAt!==null&&(!time(v.stoppedAt)||Date.parse(v.stoppedAt)<Date.parse(v.acceptedAt)))throw Error('invalid_observation_stop');
  return {...v,scope:parseHostScope(v.scope)};
}
