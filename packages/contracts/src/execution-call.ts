import { HostControlError } from './host-control.ts';
import { optionalToolProfile, effectiveToolProfile } from './tool-profile.ts';
import type { ToolProfile } from './tool-profile.ts';
import { parseDemoCall } from './demo.ts';
import {parseDaemonControlRequest} from './daemon-control.ts';
import type { DemoCall } from './demo.ts';
export interface ExecutionSelection {toolProfile?:ToolProfile;taskId:string;registrationId:string;workspaceId:string;grantRevision:number}
export type ExecutionCall = Extract<DemoCall,{operation:'workspace.prepare'|'workspace.task'|'skills.stage'|'submit-agent'|'status'|'task.inspect'|'task.attempts'|'task.events'|'task.evidence'|'task.evidence.ack'|'task.observation.gaps'|'task.observation.gaps.ack'|'task.observation.recheck'|'task.events.window'|'task.events.ack'|'task.cancel'|'approval'|'respond'|'artifact'|'task.history.release'|'artifacts.release'|'artifacts.collect'|'artifacts.upload'}>;
export interface ExecutionTaskRequest {selection:ExecutionSelection;call:ExecutionCall}
export interface ExecutionSkillRequest {kind:'skills';selection:Omit<ExecutionSelection,'taskId'>;call:Extract<DemoCall,{operation:'skills.list'|'skills.read'}>}
export type ExecutionRequest=ExecutionTaskRequest|ExecutionSkillRequest;
const id=(s:unknown)=>typeof s==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s);
export function parseExecutionRequest(value:unknown):ExecutionRequest {
  if((value as {kind?:unknown})?.kind!=='skills')return parseExecutionTaskRequest(value);
  const v=value as ExecutionSkillRequest;
  if(Object.keys(v).sort().join()!=='call,kind,selection'||!v.selection||Object.keys(v.selection).filter(k=>k!=='toolProfile').sort().join()!=='grantRevision,registrationId,workspaceId')throw new HostControlError('invalid_execution_request');
  const selection=v.selection,call=parseDemoCall(v.call);
  if(!id(selection.registrationId)||!id(selection.workspaceId)||!Number.isSafeInteger(selection.grantRevision)||selection.grantRevision<1)throw new HostControlError('invalid_execution_request');
  if(call.operation!=='skills.list'&&call.operation!=='skills.read')throw new HostControlError('execution_operation_forbidden');
  if(call.payload.workspaceId!==selection.workspaceId)throw new HostControlError('execution_scope_mismatch');
  return {kind:'skills',selection:{...optionalToolProfile(selection),registrationId:selection.registrationId,workspaceId:selection.workspaceId,grantRevision:selection.grantRevision},call};
}
export function parseExecutionSelection(value:unknown):ExecutionSelection {
  const v=value as ExecutionSelection;
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).filter(k=>k!=='toolProfile').sort().join()!=='grantRevision,registrationId,taskId,workspaceId'||!id(v.taskId)||!id(v.registrationId)||!id(v.workspaceId)||!Number.isSafeInteger(v.grantRevision)||v.grantRevision<1)throw new HostControlError('invalid_execution_request');
  return {...optionalToolProfile(v),taskId:v.taskId,registrationId:v.registrationId,workspaceId:v.workspaceId,grantRevision:v.grantRevision};
}
export function parseExecutionTaskRequest(value:unknown):ExecutionTaskRequest {
  const v=value as ExecutionTaskRequest;
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join()!=='call,selection')throw new HostControlError('invalid_execution_request');
  const selection=parseExecutionSelection(v.selection);
  // These operations need paired Task ownership and are unavailable to the legacy Demo channel.
  const pairedOnly=v.call?.operation==='task.history.release'||v.call?.operation==='artifacts.release'||v.call?.operation==='task.attempts'||v.call?.operation==='submit-agent';
  let call:DemoCall;
  if(pairedOnly){
    if(!v.call||Object.keys(v.call).sort().join()!=='operation,payload')throw new HostControlError('invalid_execution_request');
    const parsed=parseDaemonControlRequest({protocolVersion:1,id:'validate',daemonInstanceId:'validate',...v.call});
    call={operation:parsed.operation,payload:parsed.payload} as DemoCall;
  }else call=parseDemoCall(v.call);
  if(!['workspace.prepare','workspace.task','skills.stage','submit-agent','status','task.inspect','task.attempts','task.events','task.evidence','task.evidence.ack','task.observation.gaps','task.observation.gaps.ack','task.observation.recheck','task.events.window','task.events.ack','task.cancel','approval','respond','artifact','task.history.release','artifacts.release','artifacts.collect','artifacts.upload'].includes(call.operation))throw new HostControlError('execution_operation_forbidden');
  if('taskId' in call.payload&&call.payload.taskId!==selection.taskId||call.operation==='workspace.prepare'&&call.payload.workspaceId!==selection.workspaceId||call.operation==='submit-agent'&&call.payload.registrationId!==selection.registrationId)throw new HostControlError('execution_scope_mismatch');
  if(call.operation==='submit-agent'&&effectiveToolProfile(call.payload.execution.toolProfile)!==effectiveToolProfile(selection.toolProfile))throw new HostControlError('execution_tool_profile_mismatch');
  return {selection,call:call as ExecutionCall};
}
