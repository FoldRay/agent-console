import {parseSessionResume} from './session-resume.ts';
import { optionalToolProfile } from './tool-profile.ts';
import type { ToolProfile } from './tool-profile.ts';
import type {SessionResume} from './session-resume.ts';
import { parseSkillReferences } from './skills.ts';
import { parseArtifactOutputs } from './artifacts.ts';
import type { ArtifactOutput } from './artifacts.ts';
import type { SkillReference } from './skills.ts';
import { HostControlError } from './host-control.ts';
import { parseLocalStartCommand } from './local-start.ts';
import type { LocalStartCommand } from './local-start.ts';
export type AgentKind = 'codex' | 'claude';
export interface NativeCommand { file: string; args: string[] }
export interface AgentRegistrationInput { registrationId: string; agentKind: AgentKind; nativeCommand: NativeCommand; workspaceIds: string[] }
export interface RegisteredExecution { toolProfile?:ToolProfile; outputs?: ArtifactOutput[]; skills?: SkillReference[]; prompt: string; allowedFiles: string[]; executionTimeoutMs: number; approvalWaitMs: number }
export interface RecoveryStart extends SessionResume { priorCommandId: string }
export interface RegisteredStartInput { recovery?: RecoveryStart; command: LocalStartCommand; taskId: string; registrationId: string; expectedRevision: number; execution: RegisteredExecution }
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) throw new HostControlError('invalid_registration_input');
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new HostControlError('invalid_registration_input');
  return value;
}
function text(value: unknown, max: number, empty = false): string {
  if (typeof value !== 'string' || (!value && !empty) || value.length > max || value.includes('\0')) throw new HostControlError('invalid_registration_input');
  return value;
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new HostControlError('invalid_registration_input');
  return value;
}
export function parseAgentRegistration(value: unknown): AgentRegistrationInput {
  const r = record(value, ['registrationId', 'agentKind', 'nativeCommand', 'workspaceIds']);
  if (r.agentKind !== 'codex' && r.agentKind !== 'claude') throw new HostControlError('invalid_registration_input');
  const native = record(r.nativeCommand, ['file', 'args']);
  if (!Array.isArray(native.args) || native.args.length > 16 || !Array.isArray(r.workspaceIds) || r.workspaceIds.length < 1 || r.workspaceIds.length > 64) throw new HostControlError('invalid_registration_input');
  return { registrationId: id(r.registrationId), agentKind: r.agentKind,
    nativeCommand: { file: text(native.file, 4096), args: native.args.map(arg => text(arg, 4096, true)) }, workspaceIds: [...new Set(r.workspaceIds.map(id))].sort() };
}
export function parseRegisteredStart(value: unknown): RegisteredStartInput {
  const hasRecovery=!!value&&typeof value==='object'&&Object.hasOwn(value,'recovery');
  const r = record(value, ['command', 'taskId', 'registrationId', 'expectedRevision', 'execution',...(hasRecovery?['recovery']:[])]);
  let recovery:RecoveryStart|undefined;
  if(hasRecovery){const v=record(r.recovery,['priorCommandId','priorAttemptId','nativeSessionId']);recovery={priorCommandId:id(v.priorCommandId),...parseSessionResume({priorAttemptId:v.priorAttemptId,nativeSessionId:v.nativeSessionId})};}
  const hasSkills = !!r.execution && typeof r.execution === 'object' && Object.hasOwn(r.execution, 'skills');
  const hasOutputs = !!r.execution && typeof r.execution === 'object' && Object.hasOwn(r.execution, 'outputs');
  const hasProfile = !!r.execution && typeof r.execution === 'object' && Object.hasOwn(r.execution, 'toolProfile');
  const e = record(r.execution, ['prompt', 'allowedFiles', 'executionTimeoutMs', 'approvalWaitMs', ...(hasSkills ? ['skills'] : []), ...(hasOutputs ? ['outputs'] : []), ...(hasProfile ? ['toolProfile'] : [])]);
  if (!Array.isArray(e.allowedFiles) || e.allowedFiles.length > 256) throw new HostControlError('invalid_registration_input');
  const executionTimeoutMs = integer(e.executionTimeoutMs, 1000, 600000);
  let outputs: ArtifactOutput[] | undefined;
  if (hasOutputs) {
    try { outputs = parseArtifactOutputs(e.outputs); } catch { throw new HostControlError('invalid_registration_input'); }
    if (JSON.stringify([...new Set(e.allowedFiles)].sort()) !== JSON.stringify(outputs.map(o => o.path).sort())) throw new HostControlError('invalid_registration_input');
  }
  return { ...(recovery?{recovery}:{}), command: parseLocalStartCommand(r.command), taskId: id(r.taskId), registrationId: id(r.registrationId), expectedRevision: integer(r.expectedRevision, 1),
    execution: { ...optionalToolProfile(e), ...(outputs ? { outputs: outputs.filter(o => o.path !== 'result.md') } : {}), ...(hasSkills ? { skills: parseSkillReferences(e.skills) } : {}), prompt: text(e.prompt, 64000), allowedFiles: [...new Set(e.allowedFiles.map(p => text(p, 1024)))].sort(), executionTimeoutMs,
      approvalWaitMs: integer(e.approvalWaitMs, 100, executionTimeoutMs) } };
}
