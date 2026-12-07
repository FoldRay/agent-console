import {parseApiNode} from './api-capability.ts';
import type {JobJson} from './external-job.ts';
import {parseArtifactOutputs} from './artifacts.ts';
import type {ArtifactOutput} from './artifacts.ts';
import { normalizeRunTitle } from './run-title.ts';
export interface SupervisorDefinition {
  workflows?: {id:string;revision:number}[];
  apiCapabilities?: {id:string;revision:number}[];
  name: string; description: string; prompt: string; plannerAgentId: string; agentIds: string[];
  roles: { id: string; revision: number }[]; maxRounds: number; maxTasks: number; maxMinutes: number;
}
export interface SupervisorInput { goal: string; materials: string; criteria: string }
export interface Delegation { outputs?: ArtifactOutput[]; name: string; roleId: string; roleRevision: number; agentId: string; prompt: string; inputTaskIds: string[] }
export interface ApiDelegation {type:'call_api';reason:string;name:string;roleId:string;roleRevision:number;capabilityId:string;capabilityRevision:number;prompt:string;parameters:Record<string,JobJson>;inputTaskIds:string[];outputs?:ArtifactOutput[]}
export type SupervisorDecision = { runTitle?: string } & (ApiDelegation | { type: 'delegate'; reason: string; tasks: Delegation[] } | {type:'run_workflow';reason:string;workflowId:string;workflowRevision:number;input:string} | { type: 'ask_user'; reason: string; question: string } | { type: 'finish'; reason: string; result: string; evidenceTaskIds: string[];evidenceRunIds?:string[] });
export function supervisorText(v: unknown, max: number, empty = false): v is string { return typeof v === 'string' && (empty || !!v.trim()) && v.length <= max && !v.includes('\0'); }
function object(v: any, allowed: string[]) { return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => allowed.includes(k)); }
function id(v: unknown): v is string { return typeof v === 'string' && /^[\w.-]{1,128}$/.test(v); }
function integer(v: unknown, max: number): v is number { return Number.isSafeInteger(v) && Number(v) > 0 && Number(v) <= max; }
function ids(v: unknown, max: number, empty = false): v is string[] { return Array.isArray(v) && (empty || v.length > 0) && v.length <= max && v.every(id) && new Set(v).size === v.length; }
export function parseSupervisorDefinition(value: unknown): SupervisorDefinition {
  const v = value as SupervisorDefinition;
  if (!object(v, ['name','description','prompt','plannerAgentId','agentIds','roles','maxRounds','maxTasks','maxMinutes','workflows','apiCapabilities']) || !supervisorText(v.name,120) || !supervisorText(v.description,2000,true) || !supervisorText(v.prompt,8000) || !id(v.plannerAgentId) || !ids(v.agentIds,16) || !Array.isArray(v.roles) || !v.roles.length || v.roles.length > 12 || !v.roles.every(r => object(r,['id','revision']) && id(r.id) && integer(r.revision,1000000)) || new Set(v.roles.map(r=>r.id)).size !== v.roles.length || !integer(v.maxRounds,12) || !integer(v.maxTasks,30) || !integer(v.maxMinutes,120)) throw new Error('invalid_supervisor_definition');
  if(Object.hasOwn(v,'workflows')&&(!Array.isArray(v.workflows)||v.workflows.length>12||!v.workflows.every(w=>object(w,['id','revision'])&&id(w.id)&&integer(w.revision,1000000))||new Set(v.workflows.map(w=>w.id)).size!==v.workflows.length))throw new Error('invalid_supervisor_definition');
  if(Object.hasOwn(v,'apiCapabilities')&&(!Array.isArray(v.apiCapabilities)||v.apiCapabilities.length>12||!v.apiCapabilities.every(w=>object(w,['id','revision'])&&id(w.id)&&integer(w.revision,1000000))||new Set(v.apiCapabilities.map(w=>w.id)).size!==v.apiCapabilities.length))throw new Error('invalid_supervisor_definition');
  return { ...v, ...(v.apiCapabilities?{apiCapabilities:v.apiCapabilities.map(w=>({...w}))}:{}), ...(v.workflows?{workflows:v.workflows.map(w=>({...w}))}:{}), agentIds: [...v.agentIds], roles: v.roles.map(r=>({...r})) };
}
export function parseSupervisorInput(value: unknown): SupervisorInput {
  const v = value as SupervisorInput;
  if (!object(v,['goal','materials','criteria']) || !supervisorText(v.goal,6000) || !supervisorText(v.materials,10000,true) || !supervisorText(v.criteria,2000)) throw new Error('invalid_supervisor_input');
  return { goal:v.goal, materials:v.materials, criteria:v.criteria };
}
/** Models may explicitly name the mandatory summary; internal contracts always store extras. */
function supervisorOutputs(value:unknown):ArtifactOutput[] {
  if(!Array.isArray(value))return parseArtifactOutputs(value);
  let summarySeen=false;
  const extras=value.filter(raw=>{
    if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&Object.keys(raw).sort().join()==='path,required'&&raw.path==='result.md'&&raw.required===true&&!summarySeen){summarySeen=true;return false;}
    return true;
  });
  return parseArtifactOutputs(extras).filter(output=>output.path!=='result.md');
}
export function parseSupervisorDecision(value: unknown): SupervisorDecision {
  const source = value as SupervisorDecision;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('invalid_supervisor_decision');
  const { runTitle, ...v } = source;
  const normalized = normalizeRunTitle(runTitle);
  const title = normalized ? { runTitle: normalized } : {};
  if (!v || !supervisorText(v.reason,2000)) throw new Error('invalid_supervisor_decision');
  if (v.type === 'delegate' && object(v,['type','reason','tasks']) && Array.isArray(v.tasks) && v.tasks.length > 0 && v.tasks.length <= 5 && v.tasks.every(t => object(t,['name','roleId','roleRevision','agentId','prompt','inputTaskIds','outputs']) && supervisorText(t.name,120) && id(t.roleId) && integer(t.roleRevision,1000000) && id(t.agentId) && supervisorText(t.prompt,8000) && ids(t.inputTaskIds,30,true))) return { ...title, type:v.type, reason:v.reason, tasks:v.tasks.map(t=>({...t,...(t.outputs!==undefined?{outputs:supervisorOutputs(t.outputs)}:{}),inputTaskIds:[...t.inputTaskIds]})) };
  if(v.type==='call_api'&&object(v,['type','reason','name','roleId','roleRevision','capabilityId','capabilityRevision','prompt','parameters','inputTaskIds','outputs'])&&supervisorText(v.name,120)&&id(v.roleId)&&integer(v.roleRevision,1000000)&&supervisorText(v.prompt,8000)&&ids(v.inputTaskIds,30,true)){
    const api=parseApiNode({id:v.capabilityId,revision:v.capabilityRevision,parameters:v.parameters},false);
    return {...title,type:v.type,reason:v.reason,name:v.name,roleId:v.roleId,roleRevision:v.roleRevision,capabilityId:api.id,capabilityRevision:api.revision,prompt:v.prompt,parameters:api.parameters,inputTaskIds:[...v.inputTaskIds],...(v.outputs!==undefined?{outputs:supervisorOutputs(v.outputs)}: {})};
  }
  if(v.type==='run_workflow'&&object(v,['type','reason','workflowId','workflowRevision','input'])&&id(v.workflowId)&&integer(v.workflowRevision,1000000)&&supervisorText(v.input,8000))return {...title,type:v.type,reason:v.reason,workflowId:v.workflowId,workflowRevision:v.workflowRevision,input:v.input};
  if (v.type === 'ask_user' && object(v,['type','reason','question']) && supervisorText(v.question,2000)) return {...title,type:v.type,reason:v.reason,question:v.question};
  if (v.type === 'finish' && object(v,['type','reason','result','evidenceTaskIds','evidenceRunIds']) && supervisorText(v.result,16000) && ids(v.evidenceTaskIds,30,true)&&(!Object.hasOwn(v,'evidenceRunIds')||ids(v.evidenceRunIds,12,true))) return {...title,type:v.type,reason:v.reason,result:v.result,evidenceTaskIds:[...v.evidenceTaskIds],...(v.evidenceRunIds?{evidenceRunIds:[...v.evidenceRunIds]}:{})};
  throw new Error('invalid_supervisor_decision');
}
