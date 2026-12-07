import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parseAgentRegistration, effectiveToolProfile } from '@agent-console/contracts';
import {requireDevelopmentCapability} from './development-capability.ts';
import {requireRuntimeReadRoots} from './runtime-read-roots.ts';
import type { AgentKind, AgentRegistrationInput } from '@agent-console/contracts';
import { AgentRegistrationError } from './agent-store.ts';
import type { AgentStore, AgentProbe, AgentRegistration, AgentSandboxCheck } from './agent-store.ts';
import type { WorkspaceStore } from './workspace-store.ts';
const execute = promisify(execFile);
export interface AgentProbeProtocol { adapterVersion: string; versionPattern: RegExp; helpArgs: string[]; requiredHelp: string[] }
export function agentFileIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw new AgentRegistrationError('agent_entry_not_file');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
}
export async function probeAgent(config: AgentRegistrationInput, protocol: AgentProbeProtocol, cwd: string, signal?: AbortSignal): Promise<AgentProbe> {
  const probe: AgentProbe = { status: 'unavailable', compatibility: 'unverified', version: null, adapterVersion: protocol.adapterVersion,
    resolvedFile: null, fingerprint: null, diagnostic: null, checkedAt: new Date().toISOString() };
  try {
    if (/\.(cmd|bat)$/i.test(config.nativeCommand.file)) throw new AgentRegistrationError('agent_shell_launcher_unsupported');
    const file = realpathSync(config.nativeCommand.file); const fingerprint = agentFileIdentity(file);
    probe.resolvedFile = file; probe.fingerprint = fingerprint;
    const run = async (args: string[]) => {
      try {
        const result = await execute(file, [...config.nativeCommand.args, ...args], { cwd, encoding: 'utf8', timeout: 5000,
          maxBuffer: 1024 * 1024, windowsHide: true, killSignal: 'SIGKILL', ...(signal ? { signal } : {}) });
        return result.stdout.replace(/\r/g, '');
      } catch { throw new AgentRegistrationError('agent_probe_failed'); }
    };
    const version = protocol.versionPattern.exec(await run(['--version']))?.[1];
    if (!version) throw new AgentRegistrationError('agent_version_unrecognized');
    probe.version = version;
    const help = await run(protocol.helpArgs);
    if (!protocol.requiredHelp.every(flag => help.includes(flag))) throw new AgentRegistrationError('agent_entry_contract_missing');
    if (version !== protocol.versionPattern.exec(await run(['--version']))?.[1] || file !== realpathSync(config.nativeCommand.file) || fingerprint !== agentFileIdentity(file)) throw new AgentRegistrationError('agent_changed_during_probe');
    probe.status = 'entry_checked';
  } catch (error) { probe.diagnostic = error instanceof AgentRegistrationError ? error.message : 'agent_entry_unavailable'; }
  return probe;
}
/** Registration is local owner configuration. No platform publication or login checks. */
export class LocalAgentManager {
  #store: AgentStore; #workspaces: WorkspaceStore; #directory: string; #describe: (kind: AgentKind) => AgentProbeProtocol;
  #enableAttempts = new Set<{ id: string; controller: AbortController }>();
  #signal: AbortSignal | undefined; #queue: Promise<unknown> = Promise.resolve();
  constructor(store: AgentStore, workspaces: WorkspaceStore, directory: string, describe: (kind: AgentKind) => AgentProbeProtocol, signal?: AbortSignal) {
    this.#store = store; this.#workspaces = workspaces; this.#directory = directory; this.#describe = describe; this.#signal = signal;
  }
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const task = this.#queue.then(() => { if (this.#signal?.aborted) throw new AgentRegistrationError('daemon_stopping'); return work(); });
    this.#queue = task.catch(() => {}); return task;
  }
  register(input: unknown): Promise<AgentRegistration> {
    return this.#serial(async () => {
      const config = parseAgentRegistration(input);
      if (!isAbsolute(config.nativeCommand.file)) throw new AgentRegistrationError('agent_absolute_entry_required');
      config.nativeCommand.file = resolve(config.nativeCommand.file);
      const old = this.#store.matching(config); if (old) return old;
      for (const id of config.workspaceIds) if (!this.#workspaces.grant(id).enabled) throw new AgentRegistrationError('workspace_disabled');
      const probe = await probeAgent(config, this.#describe(config.agentKind), this.#directory, this.#signal);
      return this.#store.register(config, probe);
    });
  }
  disable(id: string): AgentRegistration {
    // A repeated disable also supersedes queued/in-flight enables while already disabled.
    for (const attempt of this.#enableAttempts) if (attempt.id === id) attempt.controller.abort();
    return this.#store.disable(id);
  }
  enable(id: string, expectedRevision: number): Promise<AgentRegistration> {
    const attempt = { id, controller: new AbortController() };
    this.#enableAttempts.add(attempt);
    return this.#serial(async () => {
      if (attempt.controller.signal.aborted) throw new AgentRegistrationError('registration_changed');
      const prior = this.#store.get(id);
      if (prior.revision !== expectedRevision) throw new AgentRegistrationError('registration_changed');
      if (prior.removal) throw new AgentRegistrationError('agent_removed');
      if (prior.enabled) return prior;
      for (const workspaceId of prior.workspaceIds) if (!this.#workspaces.grant(workspaceId).enabled) throw new AgentRegistrationError('workspace_disabled');
      const signal = AbortSignal.any([attempt.controller.signal, ...(this.#signal ? [this.#signal] : [])]);
      const probe = await probeAgent(prior, this.#describe(prior.agentKind), this.#directory, signal);
      if (signal.aborted) throw new AgentRegistrationError(this.#signal?.aborted ? 'daemon_stopping' : 'registration_changed');
      return this.#store.enable(id, expectedRevision, probe);
    }).finally(() => this.#enableAttempts.delete(attempt));
  }
  refresh(id: string, expectedRevision: number): Promise<AgentRegistration> {
    return this.#serial(async () => {
      const prior = this.#store.get(id);
      if (prior.revision !== expectedRevision) throw new AgentRegistrationError('registration_changed');
      if (prior.removal) throw new AgentRegistrationError('agent_removed');
      const probe = await probeAgent(prior, this.#describe(prior.agentKind), this.#directory, this.#signal);
      return this.#store.recordProbe(id, expectedRevision, probe);
    });
  }
  async verifyStart(commandId: string): Promise<void> {
    const binding = this.#store.start(commandId); if (!binding) return;
    this.#store.requireUsable(binding.registrationId, binding.revision, binding.request.taskId);
    await this.refresh(binding.registrationId, binding.revision);
    this.#store.requireUsable(binding.registrationId, binding.revision, binding.request.taskId);
    if(effectiveToolProfile(binding.request.execution.toolProfile)==='workspace_development_v1'){
      requireDevelopmentCapability(this.#store.get(binding.registrationId));
      try{requireRuntimeReadRoots(binding.snapshot.runtimeReadRoots??[]);}catch{throw new AgentRegistrationError('runtime_read_roots_changed');}
    }
  }
  verifySandbox(id:string,expectedRevision:number,verify:(registration:AgentRegistration,signal?:AbortSignal)=>Promise<Pick<AgentSandboxCheck,'status'|'diagnostic'>>,allowModel=false):Promise<AgentRegistration> {
    return this.#serial(async()=>{
      if(this.#store.get(id).agentKind==='claude'&&!allowModel)throw new AgentRegistrationError('sandbox_probe_model_consent_required');
      let current=this.#store.beginSandboxCheck(id,expectedRevision);
      const refresh=async()=>{
        const probe=await probeAgent(current,this.#describe(current.agentKind),this.#directory,this.#signal);
        current=this.#store.recordProbe(id,expectedRevision,probe);
        if(current.revision!==expectedRevision)throw new AgentRegistrationError('registration_changed');
      };
      await refresh();
      let result:Pick<AgentSandboxCheck,'status'|'diagnostic'>;
      if(current.probe.status!=='entry_checked')result={status:'failed',diagnostic:'sandbox_probe_entry_unavailable'};
      else {
        result=await verify(current,this.#signal);
        await refresh();
      }
      if(this.#signal?.aborted)throw new AgentRegistrationError('daemon_stopping');
      return this.#store.recordSandboxCheck(id,expectedRevision,{...result,scope:current.agentKind==='codex'?'codex_command_sandbox_v3':'claude_bash_sandbox_v1',registrationRevision:expectedRevision,
        nativeVersion:current.probe.version,adapterVersion:current.probe.adapterVersion,platform:process.platform,arch:process.arch,nodeVersion:process.version,checkedAt:new Date().toISOString()});
    });
  }
}
