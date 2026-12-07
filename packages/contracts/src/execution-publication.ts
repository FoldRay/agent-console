import { HostControlError } from './host-control.ts';
import { optionalToolProfile } from './tool-profile.ts';
import type { ToolProfile } from './tool-profile.ts';
export interface ExecutionTarget { origin:string; deviceId:string; teamId:string; ownerSubject:string }
export interface ExecutionAuthorize { interactiveTerminal?:true; expectedTarget?:ExecutionTarget; toolProfile?:ToolProfile; registrationId:string; agentRevision:number; expectedRevision:number; workspaceIds:string[] }
export type TerminalAuthorize = Omit<ExecutionAuthorize, 'interactiveTerminal' | 'toolProfile' | 'expectedTarget'> & { expectedTarget: ExecutionTarget };
export function parseTerminalAuthorize(value: unknown): TerminalAuthorize {
  const input = parseExecutionAuthorize(value);
  if (!input.expectedTarget || input.interactiveTerminal || input.toolProfile) throw new HostControlError('invalid_execution_authorization');
  return {...input, expectedTarget: input.expectedTarget};
}
export function sameExecutionTarget(a:ExecutionTarget,b:ExecutionTarget):boolean {
  return a.origin===b.origin&&a.deviceId===b.deviceId&&a.teamId===b.teamId&&a.ownerSubject===b.ownerSubject;
}
export function parseExecutionAuthorize(value:unknown):ExecutionAuthorize {
  const v=value as ExecutionAuthorize;
  const id=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
  if(!v||typeof v!=='object'||Array.isArray(v)||('interactiveTerminal' in v && v.interactiveTerminal!==true)||Object.keys(v).filter(k=>k!=='interactiveTerminal'&&k!=='toolProfile'&&k!=='expectedTarget').sort().join()!=='agentRevision,expectedRevision,registrationId,workspaceIds'||!id(v.registrationId)||!Number.isSafeInteger(v.agentRevision)||v.agentRevision<1||!Number.isSafeInteger(v.expectedRevision)||v.expectedRevision<0||!Array.isArray(v.workspaceIds)||v.workspaceIds.length<1||v.workspaceIds.length>64||v.workspaceIds.some(w=>!id(w)))throw new HostControlError('invalid_execution_authorization');
  return {...(v.interactiveTerminal?{interactiveTerminal:true}:{}),...(v.expectedTarget===undefined?{}:{expectedTarget:parseExecutionTarget(v.expectedTarget)}),...optionalToolProfile(v),registrationId:v.registrationId,agentRevision:v.agentRevision,expectedRevision:v.expectedRevision,workspaceIds:[...new Set(v.workspaceIds)].sort()};
}

export function parseExecutionTarget(value:unknown):ExecutionTarget {
 const v=value as ExecutionTarget;
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join()!=='deviceId,origin,ownerSubject,teamId'||[v.deviceId,v.teamId,v.ownerSubject].some(x=>typeof x!=='string'||!x||x.length>128||/[\x00-\x1f\x7f]/.test(x))||typeof v.origin!=='string'||v.origin.length>2048)throw new HostControlError('invalid_execution_authorization');
 if(!/^https?:\/\/[^/?#@\s]+$/.test(v.origin))throw new HostControlError('invalid_execution_authorization');
 return {origin:v.origin,deviceId:v.deviceId,teamId:v.teamId,ownerSubject:v.ownerSubject};
}
