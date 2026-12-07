import {parseExternalJobRequest} from './external-job.ts';
import type {JobJson} from './external-job.ts';
export interface ApiCapabilityDefinition {name:string;description:string;endpoint:{id:string;revision:number};remoteCapability:string;maxMinutes:number}
export interface ApiCapabilitySnapshot {id:string;revision:number;definition:ApiCapabilityDefinition}
export interface ApiNodeReference {id:string;revision:number;parameters:Record<string,JobJson>}
export interface ApiNodeSnapshot extends ApiNodeReference {definition:ApiCapabilityDefinition}
export const apiReferenceId=(v:unknown):v is string=>typeof v==='string'&&/^[\w.-]{1,128}$/.test(v);
const version=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>0&&Number(v)<=1000000;
const object=(v:any,keys:string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>keys.includes(k));
export function parseApiCapabilityDefinition(value:unknown):ApiCapabilityDefinition {
 const v=value as ApiCapabilityDefinition;
 if(!object(v,['name','description','endpoint','remoteCapability','maxMinutes'])||typeof v.name!=='string'||!v.name.trim()||v.name.length>120||v.name.includes('\0')||typeof v.description!=='string'||v.description.length>2000||v.description.includes('\0')||!object(v.endpoint,['id','revision'])||!apiReferenceId(v.endpoint.id)||!version(v.endpoint.revision)||typeof v.remoteCapability!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v.remoteCapability)||!Number.isSafeInteger(v.maxMinutes)||v.maxMinutes<1||v.maxMinutes>120)throw Error('invalid_api_capability');
 return {...v,endpoint:{...v.endpoint}};
}
export function parseApiNode(value:unknown,snapshot:false):ApiNodeReference;
export function parseApiNode(value:unknown,snapshot:true):ApiNodeSnapshot;
export function parseApiNode(value:unknown,snapshot:boolean):ApiNodeReference|ApiNodeSnapshot {
 const v=value as ApiNodeSnapshot;
 if(!object(v,snapshot?['id','revision','parameters','definition']:['id','revision','parameters'])||!apiReferenceId(v.id)||!version(v.revision))throw Error('invalid_api_node');
 const input=parseExternalJobRequest({protocolVersion:1,requestId:'validate',capability:'validate',input:v.parameters}).input;
 return {id:v.id,revision:v.revision,parameters:input,...(snapshot?{definition:parseApiCapabilityDefinition(v.definition)}:{})};
}
