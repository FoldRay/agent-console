import {prepareArtifactDirectories,ArtifactStaging,requireDevelopmentCapability,requireRuntimeReadRoots} from '@agent-console/local-runtime';
import { resolve, join, dirname } from 'node:path';
import { parseLocalStartCommand, sameHostScope, parseRegisteredStart, HostControlError, effectiveToolProfile } from '@agent-console/contracts';
import type { LocalStartCommand, ArtifactCollection } from '@agent-console/contracts';
import { relativeWorkspaceFile, WorkspaceError } from '@agent-console/local-runtime';
import type { DaemonStore, GitWorkspaceManager, AgentStartBinding } from '@agent-console/local-runtime';
import { parseHostLaunch } from './execution-host.ts';
import type { HostLaunch } from './execution-host.ts';
import { launchDetachedSnapshot } from './host-controller.ts';
export interface ResolvedLocalStart { command: LocalStartCommand; launch: HostLaunch }
export function parseResolvedLocalStart(value: unknown): ResolvedLocalStart {
  return parseResolvedStart(value,false);
}
function parseResolvedStart(value: unknown, registeredDevelopment: boolean): ResolvedLocalStart {
  const r = value as ResolvedLocalStart;
  if (!r || typeof r !== 'object' || Object.keys(r).length !== 2 || !Object.hasOwn(r, 'command') || !Object.hasOwn(r, 'launch')) throw new Error('invalid_resolved_start');
  const command = parseLocalStartCommand(r.command);
  if(!registeredDevelopment&&effectiveToolProfile((r.launch as HostLaunch)?.toolProfile)!=='fixed_files_v1')throw new HostControlError('execution_tool_profile_unsupported');
  const launch = parseHostLaunch(r.launch);
  const keys = [...(registeredDevelopment?['runtimeReadRoots']:[]),'toolProfile', 'skills', 'agentKind', 'controlTransport', 'scope', 'cwd', 'stateDirectory', 'allowedFiles', 'prompt', 'executionTimeoutMs', 'approvalWaitMs', 'nativeCommand'];
  if (Object.keys(launch).some(k => !keys.includes(k)) || Object.keys(launch.nativeCommand).some(k => !['file', 'args'].includes(k)) ||
    launch.controlTransport !== 'ipc' || !sameHostScope(command.scope, launch.scope)) throw new Error('invalid_resolved_start');
  const normalized: HostLaunch = { ...launch, scope: command.scope, agentKind: launch.agentKind ?? 'codex', cwd: resolve(launch.cwd),
    stateDirectory: resolve(launch.stateDirectory), allowedFiles: [...new Set(launch.allowedFiles.map(p => resolve(p)))].sort(),
    nativeCommand: { file: resolve(launch.nativeCommand.file), args: [...launch.nativeCommand.args] } };
  if (Buffer.byteLength(JSON.stringify(normalized)) > 1024 * 1024) throw new Error('launch_config_limit');
  return { command, launch: normalized };
}
/** Claim is committed before any external effect. Unconfirmed calls are never retried here. */
export async function dispatchLocalStart(store: DaemonStore, launch: (value: unknown) => Promise<unknown> = launchDetachedSnapshot, now = Date.now, verify?: (commandId: string) => Promise<void>): Promise<void> {
  const claim = store.claimStart(now());
  if (!claim) return;
  try { await verify?.(claim.commandId); }
  catch { store.rejectBeforeLaunch(claim.commandId,now());return; }
  try { await launch(claim.plan); }
  catch { store.markLaunchUnknown(claim.commandId,now()); }
}

/** Resolves only local owner configuration. No platform executable selection or grants implied. */
export async function acceptWorkspaceStart(store: DaemonStore, manager: GitWorkspaceManager,
  input: { command: LocalStartCommand; taskId: string; execution: unknown }, agentBinding?: AgentStartBinding, beforeAdmission?:()=>void, preserved?:ArtifactCollection) {
  const task = store.workspaces.task(input.taskId);
  if (!task) throw new WorkspaceError('task_workspace_not_found');
  const execution = input.execution as Omit<HostLaunch, 'cwd' | 'stateDirectory' | 'scope' | 'controlTransport'>;
  const keys = ['toolProfile', 'skills', 'agentKind', 'allowedFiles', 'prompt', 'executionTimeoutMs', 'approvalWaitMs', 'nativeCommand'];
  if (!execution || typeof execution !== 'object' || Array.isArray(execution) || Object.keys(execution).some(k => !keys.includes(k)) || !Array.isArray(execution.allowedFiles)) throw new WorkspaceError('invalid_workspace_execution');
  const development=effectiveToolProfile(execution.toolProfile)==='workspace_development_v1';
  if(development&&!agentBinding)throw new HostControlError('execution_tool_profile_unsupported');
  const reads=development?requireDevelopmentCapability(agentBinding!.snapshot):undefined;
  let resolved: ResolvedLocalStart;
  try {
    resolved = parseResolvedStart({ command: input.command, launch: { ...execution,...(reads?{runtimeReadRoots:reads}:{}), controlTransport: 'ipc', scope: input.command.scope,
      cwd: task.directory, stateDirectory: join(dirname(task.directory), agentBinding?.request.recovery?'execution-'+encodeURIComponent(input.command.scope.attemptId):'execution'),
      allowedFiles: execution.allowedFiles.map(file => join(task.directory, relativeWorkspaceFile(file))) } },development);
  } catch { throw new WorkspaceError('invalid_workspace_execution'); }
  // Retransmission reconciles the original immutable command, even after disablement.
  if (!store.startReceipt(input.command.commandId)) await manager.verify(input.taskId);
  beforeAdmission?.();
  if(development){
    requireDevelopmentCapability(store.agents.requireUsable(agentBinding!.registrationId,agentBinding!.revision,input.taskId));
    requireRuntimeReadRoots(reads);
  }
  if(agentBinding?.request.recovery){
    if(store.startReceipt(input.command.commandId))return store.acceptStart(resolved.command,resolved.launch,Date.now(),input.taskId,agentBinding,preserved);
    const proof=store.verifyRecovery(agentBinding.request);
    const {priorAttemptId,nativeSessionId}=agentBinding.request.recovery;
    resolved.launch={...resolved.launch,resume:{priorAttemptId,nativeSessionId},executionDeadline:new Date(Math.min(proof.deadline,Date.parse(input.command.issuedAt)+resolved.launch.executionTimeoutMs)).toISOString()};
  }
  return store.acceptStart(resolved.command, resolved.launch, Date.now(), input.taskId, agentBinding,preserved);
}

export async function acceptRegisteredStart(store: DaemonStore, workspaces: GitWorkspaceManager, value: unknown, beforeAdmission?:()=>void, staging?:ArtifactStaging) {
  const input = parseRegisteredStart(value);
  beforeAdmission?.();
  const replay=()=>{const prior=store.agents.start(input.command.commandId);if(!prior)return null;
    if(JSON.stringify(prior.request)!==JSON.stringify(input))throw new HostControlError('protocol_conflict');
    return store.startReceipt(input.command.commandId)!;
  };
  const prior=replay();if(prior)return prior;
  // Do not let a previously accepted development command be relabeled as registered work.
  if (store.startReceipt(input.command.commandId)) throw new HostControlError('protocol_conflict');
  if(effectiveToolProfile(input.execution.toolProfile)==='workspace_development_v1')requireDevelopmentCapability(store.agents.get(input.registrationId));
  const agent = store.agents.requireUsable(input.registrationId, input.expectedRevision, input.taskId);
  const binding: AgentStartBinding = { registrationId: agent.registrationId, revision: agent.revision, snapshot: agent, request: input };
  let preserved:ArtifactCollection|undefined;
  if(input.recovery){
    const proof=store.verifyRecovery(input);
    if(!staging)throw new HostControlError('recovery_storage_unavailable');
    const task=await workspaces.verify(input.taskId);beforeAdmission?.();const recorded=replay();if(recorded)return recorded;store.verifyRecovery(input);
    preserved=staging.collect({taskId:input.taskId,attemptId:input.recovery.priorAttemptId,workspace:task.directory,...(proof.prior.request.execution.outputs!==undefined?{outputs:proof.prior.request.execution.outputs}:{}),exit:{attemptId:input.recovery.priorAttemptId,observation:'exit_recorded'}});
    if(preserved.issues.some(issue=>issue.code!=='missing'))throw new HostControlError('recovery_outputs_not_preserved');
  }
  const { outputs, ...execution } = input.execution;
  if(outputs!==undefined){const task=await workspaces.verify(input.taskId);beforeAdmission?.();const recorded=replay();if(recorded)return recorded;prepareArtifactDirectories(task.directory,outputs);}
  return acceptWorkspaceStart(store, workspaces, { command: input.command, taskId: input.taskId,
    execution: { ...execution, agentKind: agent.agentKind, nativeCommand: { file: agent.probe.resolvedFile!, args: agent.nativeCommand.args } } }, binding, beforeAdmission,preserved);
}
