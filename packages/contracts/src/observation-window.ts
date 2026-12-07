import {parseHostScope} from './host-control.ts';
import type {HostScope} from './host-control.ts';
export type SequenceRange = [number,number];
export interface ObservationWindow {
  protocolVersion:1;scope:HostScope;afterSeq:number;nextSeq:number;lastSeq:number;
  events:Array<{seq:number;[key:string]:unknown}>;
}
export interface ObservationReceipt {
  protocolVersion:1;scope:HostScope;receivedThroughSeq:number;receivedRanges:SequenceRange[];sourceThroughSeq:number;
}
export function sequenceRanges(sequences:readonly number[]):SequenceRange[]{
  const ranges:SequenceRange[]=[];let previous=0;
  for(const seq of sequences){
    if(!Number.isSafeInteger(seq)||seq<=previous||seq>10000)throw Error('invalid_event_sequence');
    const last=ranges.at(-1);if(last&&seq===last[1]+1)last[1]=seq;else ranges.push([seq,seq]);previous=seq;
  }
  return ranges;
}
export function parseObservationWindow(value:unknown):ObservationWindow {
  const v=value as ObservationWindow,keys=['protocolVersion','scope','afterSeq','nextSeq','lastSeq','events'];
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k))||v.protocolVersion!==1||
    !Number.isSafeInteger(v.afterSeq)||v.afterSeq<0||!Number.isSafeInteger(v.nextSeq)||v.nextSeq<v.afterSeq||!Number.isSafeInteger(v.lastSeq)||v.lastSeq<v.nextSeq||v.lastSeq>10000||
    !Array.isArray(v.events)||v.events.length>64)throw Error('invalid_event_window');
  let scope:HostScope;try{scope=parseHostScope(v.scope);}catch{throw Error('invalid_event_window');}
  let previous=v.afterSeq;
  for(const event of v.events){if(!event||typeof event!=='object'||Array.isArray(event)||!Number.isSafeInteger(event.seq)||event.seq<=previous||event.seq>v.nextSeq)throw Error('invalid_event_window');previous=event.seq;}
  // A relay can have scanned a prefix while its source has already allocated more.
  // ACK filtering may leave this prefix empty; nextSeq still never acknowledges rows.
  return {...v,scope};
}
/** Incremental ranges are bounded per acknowledgment, while the prefix is cumulative. */
export function parseObservationReceipt(value:unknown):ObservationReceipt {
  const v=value as ObservationReceipt,keys=['protocolVersion','scope','receivedThroughSeq','receivedRanges','sourceThroughSeq'];
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k))||v.protocolVersion!==1||
    !Number.isSafeInteger(v.receivedThroughSeq)||v.receivedThroughSeq<0||!Number.isSafeInteger(v.sourceThroughSeq)||v.sourceThroughSeq<v.receivedThroughSeq||v.sourceThroughSeq>10000||!Array.isArray(v.receivedRanges)||v.receivedRanges.length>64)throw Error('invalid_observation_receipt');
  let scope:HostScope;try{scope=parseHostScope(v.scope);}catch{throw Error('invalid_observation_receipt');}
  let previous=0;
  for(const range of v.receivedRanges){if(!Array.isArray(range)||range.length!==2||!Number.isSafeInteger(range[0])||!Number.isSafeInteger(range[1])||range[0]<=previous||range[1]<range[0]||range[1]>v.sourceThroughSeq)throw Error('invalid_observation_receipt');previous=range[1];}
  return {...v,scope,receivedRanges:v.receivedRanges.map(([a,b])=>[a,b])};
}
