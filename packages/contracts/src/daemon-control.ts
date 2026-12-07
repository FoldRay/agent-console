import {parseExecutionHistoryRelease} from './execution-history.ts';
import type {ExecutionHistoryRelease} from './execution-history.ts';
import {parseArtifactCollection} from './artifacts.ts';
import type {ArtifactCollection} from './artifacts.ts';
import {parseExecutionEvidenceReceipt} from './execution-evidence.ts';
import type {ExecutionEvidenceReceipt} from './execution-evidence.ts';
import {parseSourceGapReceipt} from './source-gap.ts';
import type {SourceGapReceipt} from './source-gap.ts';
import {parseObservationReceipt} from './observation-window.ts';
import type {ObservationReceipt} from './observation-window.ts';
import {parseCodexObservationHook} from './codex-hook-observation.ts';
import type {CodexObservationHook} from './codex-hook-observation.ts';
import { parseExecutionAuthorize,parseExecutionTarget,parseTerminalAuthorize } from './execution-publication.ts';
import type { ExecutionAuthorize,ExecutionTarget,TerminalAuthorize } from './execution-publication.ts';
import type { SkillFile } from './skills.ts';
import { parseObservationEnable } from './observation.ts';
import type { ObservationEnable } from './observation.ts';
import { parseAgentRegistration, parseRegisteredStart } from './agent-registration.ts';
import type { AgentRegistrationInput, RegisteredStartInput } from './agent-registration.ts';
import { parseFileApprovalResponse } from './approval.ts';
import type { FileApprovalResponse } from './approval.ts';
import { HostControlError, parseHostScope } from './host-control.ts';
import type { HostScope } from './host-control.ts';
import { parseLocalStartCommand } from './local-start.ts';
import type { LocalStartCommand } from './local-start.ts';

export type DaemonCommand =
  | {operation:'task.history.release';payload:{taskId:string;attemptId:string;receipt:ExecutionHistoryRelease}}
  | {operation:'artifacts.release';payload:{taskId:string;attemptId:string;manifest:ArtifactCollection}}
  | { operation: 'artifacts.collect'; payload: { taskId: string; attemptId: string } }
  | { operation: 'execution.authorize'; payload: ExecutionAuthorize }
  | { operation: 'execution.revoke'; payload: { registrationId:string; expectedRevision:number } }
  | { operation: 'execution.list'; payload: Record<string,never> }
  | { operation: 'terminal.authorize'; payload: TerminalAuthorize }
  | { operation: 'terminal.revoke'; payload: { registrationId:string; expectedRevision:number } }
  | { operation: 'terminal.list'; payload: Record<string,never> }
  | { operation: 'platform.pair'; payload: { origin: string; name: string; allowLoopback: boolean } }
  | { operation: 'platform.confirm'; payload: { teamId: string; ownerSubject: string } }
  | { operation: 'platform.status' | 'platform.inspect' | 'platform.forget'; payload: Record<string, never> }
  | { operation: 'observation.unpublish'; payload: { registrationId:string; expectedRevision:number } }
  | { operation: 'observation.publish'; payload: { registrationId: string; expectedRevision: number; expectedTarget?:ExecutionTarget } }
  | { operation:'observation.hook'; payload:{registrationId:string;expectedRevision:number;event:CodexObservationHook} }
  | { operation: 'observation.enable'; payload: ObservationEnable }
  | { operation: 'observation.disable'; payload: { registrationId: string } }
  | { operation: 'observation.inspect'; payload: { registrationId: string; afterSessionId: string | null; limit: number } }
  | { operation: 'observation.list'; payload: Record<string, never> }
  | { operation: 'skills.register'; payload: { sourceId: string; workspaceId: string; directory: string } }
  | { operation: 'skills.disable'; payload: { sourceId: string } }
  | { operation: 'skills.list'; payload: { workspaceId: string } }
  | { operation: 'skills.read'; payload: { workspaceId: string; sourceId: string } }
  | { operation: 'skills.stage'; payload: { taskId: string; skillId: string; revision: number; files: SkillFile[] } }
  | { operation: 'daemon.lifecycle'; payload: Record<string, never> }
  | { operation: 'hello'; payload: { token: string } }
  | { operation: 'submit'; payload: { command: LocalStartCommand; launch: unknown } }
  | { operation: 'workspace.register'; payload: { workspaceId: string; repository: string; kind?:'git'|'directory' } }
  | { operation: 'workspace.get' | 'workspace.disable'; payload: { workspaceId: string } }
  | { operation: 'workspace.list'; payload: Record<string, never> }
  | { operation: 'workspace.prepare'; payload: { workspaceId: string; taskId: string; sourceRef: string } }
  | { operation: 'workspace.task'; payload: { taskId: string } }
  | { operation: 'task.cancel'; payload: { taskId: string; cancellationId: string } }
  | { operation: 'task.inspect'; payload: { taskId: string } }
  | { operation: 'task.attempts'; payload: { taskId:string; afterAttemptId:string|null; limit:number } }
  | { operation: 'task.list'; payload: { workspaceId: string | null; registrationId: string | null; afterTaskId: string | null; limit: number } }
  | { operation: 'task.events'; payload: { taskId: string; attemptId: string | null; afterSeq: number; limit: number } }
  | { operation: 'task.observation.recheck'; payload: {taskId:string;attemptId:string;requestId:string} }
  | {operation:'task.evidence';payload:{taskId:string;attemptId:string;kind:'control'|'approval';afterSeq:number;limit:number}}
  | {operation:'task.evidence.ack';payload:{taskId:string;attemptId:string;receipt:ExecutionEvidenceReceipt}}
  | {operation:'task.observation.gaps';payload:{taskId:string;attemptId:string;afterSeq:number;limit:number}}
  | {operation:'task.observation.gaps.ack';payload:{taskId:string;attemptId:string;receipt:SourceGapReceipt}}
  | { operation: 'task.events.window'; payload: { taskId:string; attemptId:string; limit:number } }
  | { operation: 'task.events.ack'; payload: { taskId:string; attemptId:string; receipt:ObservationReceipt } }
  | { operation: 'submit-workspace'; payload: { command: LocalStartCommand; taskId: string; execution: unknown } }
  | { operation: 'agent.register'; payload: AgentRegistrationInput }
  | { operation: 'agent.runtime.configure'; payload: {registrationId:string;expectedRevision:number;readPaths:string[]} }
  | { operation: 'agent.runtime.inspect'; payload: {registrationId:string} }
  | { operation: 'agent.get' | 'agent.unregister' | 'agent.disable' | 'agent.environment'; payload: { registrationId: string } }
  | { operation: 'agent.list'; payload: { afterRegistrationId: string | null; limit: number } }
  | { operation: 'agent.refresh' | 'agent.enable'; payload: { registrationId: string; expectedRevision: number } }
  | { operation: 'agent.verify-sandbox'; payload: { registrationId:string; expectedRevision:number; allowModel?:boolean; model?:string } }
  | { operation: 'submit-agent'; payload: RegisteredStartInput }
  | { operation: 'status'; payload: { commandId: string } }
  | { operation: 'hosts'; payload: { afterHostId: string | null; limit: number } }
  | { operation: 'events'; payload: { scope: HostScope; afterSeq: number; limit: number } }
  | { operation: 'approval'; payload: { scope: HostScope; interactionId: string } }
  | { operation: 'respond'; payload: { response: FileApprovalResponse } };
export type DaemonControlRequest = { protocolVersion: 1; id: string; daemonInstanceId: string } & DaemonCommand;
function record(v: unknown, keys: string[], optional: string[] = []): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k=>!keys.includes(k)&&!optional.includes(k)) || keys.some(k => !Object.hasOwn(v, k))) throw new HostControlError('invalid_request');
  return v as Record<string, unknown>;
}
function id(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)) throw new HostControlError('invalid_request');
  return v;
}
function integer(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new HostControlError('invalid_request');
  return v;
}
export function parseDaemonControlRequest(value: unknown): DaemonControlRequest {
  const r = record(value, ['protocolVersion', 'id', 'daemonInstanceId', 'operation', 'payload']);
  if (r.protocolVersion !== 1) throw new HostControlError('invalid_request');
  const base = { protocolVersion: 1 as const, id: id(r.id), daemonInstanceId: id(r.daemonInstanceId) };
  switch (r.operation) {
    case 'execution.authorize': return {...base,operation:r.operation,payload:parseExecutionAuthorize(r.payload)};
    case 'terminal.authorize': return {...base,operation:r.operation,payload:parseTerminalAuthorize(r.payload)};
    case 'terminal.revoke': case 'execution.revoke': {const p=record(r.payload,['registrationId','expectedRevision']);return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId),expectedRevision:integer(p.expectedRevision,1)}};}
    case 'terminal.list': case 'execution.list': record(r.payload,[]);return {...base,operation:r.operation,payload:{}};
    case 'platform.pair': {
      const p=record(r.payload,['origin','name','allowLoopback']);
      if(typeof p.origin!=='string'||p.origin.length>2048||typeof p.name!=='string'||!p.name.trim()||p.name.length>80||typeof p.allowLoopback!=='boolean')throw new HostControlError('invalid_request');
      return {...base,operation:r.operation,payload:{origin:p.origin,name:p.name,allowLoopback:p.allowLoopback}};
    }
    case 'platform.confirm': {
      const p=record(r.payload,['teamId','ownerSubject']);
      if(typeof p.teamId!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(p.teamId)||typeof p.ownerSubject!=='string'||!p.ownerSubject||p.ownerSubject.length>128||/[\x00-\x1f\x7f]/.test(p.ownerSubject))throw new HostControlError('invalid_request');
      return {...base,operation:r.operation,payload:{teamId:p.teamId,ownerSubject:p.ownerSubject}};
    }
    case 'platform.status': case 'platform.inspect': case 'platform.forget': record(r.payload,[]);return {...base,operation:r.operation,payload:{}};
    case 'observation.unpublish': {const p=record(r.payload,['registrationId','expectedRevision']);return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId),expectedRevision:integer(p.expectedRevision,1)}};}
    case 'observation.publish': {const p=record(r.payload,['registrationId','expectedRevision'],['expectedTarget']);return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId),expectedRevision:integer(p.expectedRevision,1),...(p.expectedTarget===undefined?{}:{expectedTarget:parseExecutionTarget(p.expectedTarget)})}};}
    case 'observation.hook': {const p=record(r.payload,['registrationId','expectedRevision','event']);return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId),expectedRevision:integer(p.expectedRevision,1),event:parseCodexObservationHook(p.event)}};}
    case 'observation.enable': return {...base,operation:r.operation,payload:parseObservationEnable(r.payload)};
    case 'observation.disable': {const p=record(r.payload,['registrationId']);return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId)}};}
    case 'observation.list': record(r.payload,[]);return {...base,operation:r.operation,payload:{}};
    case 'observation.inspect': {
      const p=record(r.payload,['registrationId','afterSessionId','limit']);
      if(p.afterSessionId!==null&&(typeof p.afterSessionId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(p.afterSessionId)))throw new HostControlError('invalid_request');
      return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId),afterSessionId:p.afterSessionId,limit:integer(p.limit,1,64)}};
    }
    case 'skills.register': {
      const p = record(r.payload,['sourceId','workspaceId','directory']);
      if (typeof p.directory !== 'string' || !p.directory || p.directory.length > 4096 || p.directory.includes('\0')) throw new HostControlError('invalid_request');
      return {...base,operation:r.operation,payload:{sourceId:id(p.sourceId),workspaceId:id(p.workspaceId),directory:p.directory}};
    }
    case 'skills.disable': { const p=record(r.payload,['sourceId']); return {...base,operation:r.operation,payload:{sourceId:id(p.sourceId)}}; }
    case 'skills.list': { const p=record(r.payload,['workspaceId']); return {...base,operation:r.operation,payload:{workspaceId:id(p.workspaceId)}}; }
    case 'skills.read': { const p=record(r.payload,['workspaceId','sourceId']); return {...base,operation:r.operation,payload:{workspaceId:id(p.workspaceId),sourceId:id(p.sourceId)}}; }
    case 'skills.stage': {
      const p=record(r.payload,['taskId','skillId','revision','files']);
      if (!Array.isArray(p.files) || !p.files.length || p.files.length>64) throw new HostControlError('invalid_request');
      const files=p.files.map(f=>{const item=record(f,['path','content']); if(typeof item.path!=='string'||item.path.length>240||typeof item.content!=='string'||item.content.length>700000) throw new HostControlError('invalid_request'); return {path:item.path,content:item.content};});
      if (files.reduce((n,f)=>n+f.content.length,0)>710000 || typeof p.skillId!=='string' || !/^[\w.-]{1,128}$/.test(p.skillId)) throw new HostControlError('invalid_request');
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),skillId:p.skillId,revision:integer(p.revision,1),files}};
    }
    case 'daemon.lifecycle': record(r.payload, []); return { ...base, operation: 'daemon.lifecycle', payload: {} };
    case 'hello': {
      const p = record(r.payload, ['token']);
      if (typeof p.token !== 'string' || !/^[a-f0-9]{64}$/.test(p.token)) throw new HostControlError('invalid_request');
      return { ...base, operation: 'hello', payload: { token: p.token } };
    }
    case 'submit': {
      const p = record(r.payload, ['command', 'launch']);
      return { ...base, operation: 'submit', payload: { command: parseLocalStartCommand(p.command), launch: p.launch } };
    }
    case 'workspace.register': {
      const hasKind=!!r.payload&&typeof r.payload==='object'&&Object.hasOwn(r.payload,'kind');
      const p = record(r.payload, ['workspaceId', 'repository',...(hasKind?['kind']:[])]);
      if(hasKind&&p.kind!=='git'&&p.kind!=='directory')throw new HostControlError('invalid_request');
      if (typeof p.repository !== 'string' || !p.repository || p.repository.length > 4096 || p.repository.includes('\0')) throw new HostControlError('invalid_request');
      return { ...base, operation: 'workspace.register', payload: { workspaceId: id(p.workspaceId), repository: p.repository,...(hasKind?{kind:p.kind as 'git'|'directory'}:{}) } };
    }
    case 'workspace.list': record(r.payload, []); return { ...base, operation: 'workspace.list', payload: {} };
    case 'workspace.get': case 'workspace.disable': {
      const p = record(r.payload, ['workspaceId']);
      return { ...base, operation: r.operation, payload: { workspaceId: id(p.workspaceId) } };
    }
    case 'workspace.prepare': {
      const p = record(r.payload, ['workspaceId', 'taskId', 'sourceRef']);
      if (typeof p.sourceRef !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9/._-]{0,255}$/.test(p.sourceRef)) throw new HostControlError('invalid_request');
      return { ...base, operation: 'workspace.prepare', payload: { workspaceId: id(p.workspaceId), taskId: id(p.taskId), sourceRef: p.sourceRef } };
    }
    case 'workspace.task': case 'task.inspect': {
      const p = record(r.payload, ['taskId']);
      return { ...base, operation: r.operation, payload: { taskId: id(p.taskId) } };
    }
    case 'task.history.release': {
      const p=record(r.payload,['taskId','attemptId','receipt']),taskId=id(p.taskId),attemptId=id(p.attemptId),receipt=parseExecutionHistoryRelease(p.receipt);
      if(receipt.scope.attemptId!==attemptId)throw new HostControlError('history_release_conflict');
      return {...base,operation:r.operation,payload:{taskId,attemptId,receipt}};
    }
    case 'artifacts.release': {
      const p=record(r.payload,['taskId','attemptId','manifest']);
      const taskId=id(p.taskId),attemptId=id(p.attemptId),manifest=parseArtifactCollection(p.manifest);
      if(manifest.taskId!==taskId||manifest.attemptId!==attemptId)throw new HostControlError('artifact_scope_mismatch');
      return {...base,operation:r.operation,payload:{taskId,attemptId,manifest}};
    }
    case 'artifacts.collect': {
      const p = record(r.payload, ['taskId', 'attemptId']);
      return { ...base, operation: r.operation, payload: { taskId: id(p.taskId), attemptId: id(p.attemptId) } };
    }
    case 'task.cancel': {
      const p = record(r.payload, ['taskId', 'cancellationId']);
      return { ...base, operation: 'task.cancel', payload: { taskId: id(p.taskId), cancellationId: id(p.cancellationId) } };
    }
    case 'task.attempts': {
      const p=record(r.payload,['taskId','afterAttemptId','limit']);
      return {...base,operation:'task.attempts',payload:{taskId:id(p.taskId),afterAttemptId:p.afterAttemptId===null?null:id(p.afterAttemptId),limit:integer(p.limit,1,64)}};
    }
    case 'task.list': {
      const p = record(r.payload, ['workspaceId', 'registrationId', 'afterTaskId', 'limit']);
      return { ...base, operation: 'task.list', payload: { workspaceId: p.workspaceId === null ? null : id(p.workspaceId), registrationId: p.registrationId === null ? null : id(p.registrationId), afterTaskId: p.afterTaskId === null ? null : id(p.afterTaskId), limit: integer(p.limit, 1, 64) } };
    }
    case 'task.evidence': {
      const p=record(r.payload,['taskId','attemptId','kind','afterSeq','limit']);if(p.kind!=='control'&&p.kind!=='approval')throw new HostControlError('invalid_evidence_kind');
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),attemptId:id(p.attemptId),kind:p.kind,afterSeq:integer(p.afterSeq,0,p.kind==='control'?10000:50000),limit:integer(p.limit,1,64)}};
    }
    case 'task.evidence.ack': {
      const p=record(r.payload,['taskId','attemptId','receipt']),receipt=parseExecutionEvidenceReceipt(p.receipt);if(receipt.scope.attemptId!==p.attemptId)throw new HostControlError('scope_mismatch');
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),attemptId:id(p.attemptId),receipt}};
    }
    case 'task.observation.gaps': {
      const p=record(r.payload,['taskId','attemptId','afterSeq','limit']);
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),attemptId:id(p.attemptId),afterSeq:integer(p.afterSeq),limit:integer(p.limit,1,4)}};
    }
    case 'task.observation.gaps.ack': {
      const p=record(r.payload,['taskId','attemptId','receipt']),receipt=parseSourceGapReceipt(p.receipt);
      if(receipt.scope.attemptId!==p.attemptId)throw new HostControlError('scope_mismatch');
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),attemptId:id(p.attemptId),receipt}};
    }
    case 'task.observation.recheck': {
      const p=record(r.payload,['taskId','attemptId','requestId']);
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),attemptId:id(p.attemptId),requestId:id(p.requestId)}};
    }
    case 'task.events.window': {
      const p=record(r.payload,['taskId','attemptId','limit']);
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),attemptId:id(p.attemptId),limit:integer(p.limit,1,64)}};
    }
    case 'task.events.ack': {
      const p=record(r.payload,['taskId','attemptId','receipt']),receipt=parseObservationReceipt(p.receipt);
      if(receipt.scope.attemptId!==p.attemptId)throw new HostControlError('scope_mismatch');
      return {...base,operation:r.operation,payload:{taskId:id(p.taskId),attemptId:id(p.attemptId),receipt}};
    }
    case 'task.events': {
      const p = record(r.payload, ['taskId', 'attemptId', 'afterSeq', 'limit']);
      return { ...base, operation: 'task.events', payload: { taskId: id(p.taskId), attemptId: p.attemptId === null ? null : id(p.attemptId), afterSeq: integer(p.afterSeq), limit: integer(p.limit, 1, 64) } };
    }
    case 'submit-workspace': {
      const p = record(r.payload, ['command', 'taskId', 'execution']);
      return { ...base, operation: 'submit-workspace', payload: { command: parseLocalStartCommand(p.command), taskId: id(p.taskId), execution: p.execution } };
    }
    case 'agent.register': return { ...base, operation: 'agent.register', payload: parseAgentRegistration(r.payload) };
    case 'submit-agent': return { ...base, operation: 'submit-agent', payload: parseRegisteredStart(r.payload) };
    case 'agent.runtime.configure': {
      const p=record(r.payload,['registrationId','expectedRevision','readPaths']);
      if(!Array.isArray(p.readPaths)||p.readPaths.length>32||p.readPaths.some(path=>typeof path!=='string'||!path||path.length>4096||/[\x00-\x1f\x7f]/.test(path)))throw new HostControlError('invalid_request');
      return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId),expectedRevision:integer(p.expectedRevision,1),readPaths:[...p.readPaths] as string[]}};
    }
    case 'agent.environment': case 'agent.runtime.inspect': case 'agent.get': case 'agent.unregister': case 'agent.disable': {
      const p = record(r.payload, ['registrationId']);
      return { ...base, operation: r.operation, payload: { registrationId: id(p.registrationId) } };
    }
    case 'agent.list': {
      const p = record(r.payload, ['afterRegistrationId', 'limit']);
      return { ...base, operation: 'agent.list', payload: { afterRegistrationId: p.afterRegistrationId === null ? null : id(p.afterRegistrationId), limit: integer(p.limit, 1, 64) } };
    }
    case 'agent.verify-sandbox': {
      const hasConsent=!!r.payload&&typeof r.payload==='object'&&Object.hasOwn(r.payload,'allowModel');
      const hasModel=!!r.payload&&typeof r.payload==='object'&&Object.hasOwn(r.payload,'model');
      const p=record(r.payload,['registrationId','expectedRevision',...(hasConsent?['allowModel']:[]),...(hasModel?['model']:[])]);
      if(hasModel&&(p.allowModel!==true||typeof p.model!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(p.model)))throw new HostControlError('invalid_request');
      if(hasConsent&&typeof p.allowModel!=='boolean')throw new HostControlError('invalid_request');
      return {...base,operation:r.operation,payload:{registrationId:id(p.registrationId),expectedRevision:integer(p.expectedRevision,1),...(hasConsent?{allowModel:p.allowModel as boolean}:{}),...(hasModel?{model:p.model as string}:{})}};
    }
    case 'agent.refresh': case 'agent.enable': {
      const p = record(r.payload, ['registrationId', 'expectedRevision']);
      return { ...base, operation: r.operation, payload: { registrationId: id(p.registrationId), expectedRevision: integer(p.expectedRevision, 1) } };
    }
    case 'status': {
      const p = record(r.payload, ['commandId']);
      return { ...base, operation: 'status', payload: { commandId: id(p.commandId) } };
    }
    case 'hosts': {
      const p = record(r.payload, ['afterHostId', 'limit']);
      return { ...base, operation: 'hosts', payload: { afterHostId: p.afterHostId === null ? null : id(p.afterHostId), limit: integer(p.limit, 1, 64) } };
    }
    case 'events': {
      const p = record(r.payload, ['scope', 'afterSeq', 'limit']);
      return { ...base, operation: 'events', payload: { scope: parseHostScope(p.scope), afterSeq: integer(p.afterSeq), limit: integer(p.limit, 1, 64) } };
    }
    case 'approval': {
      const p = record(r.payload, ['scope', 'interactionId']);
      return { ...base, operation: 'approval', payload: { scope: parseHostScope(p.scope), interactionId: id(p.interactionId) } };
    }
    case 'respond': {
      const p = record(r.payload, ['response']);
      return { ...base, operation: 'respond', payload: { response: parseFileApprovalResponse(p.response) } };
    }
    default: throw new HostControlError('unsupported_operation');
  }
}
