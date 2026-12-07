import {AgentRegistrationError} from './agent-store.ts';
import type {AgentRegistration} from './agent-store.ts';
import {requireRuntimeReadRoots} from './runtime-read-roots.ts';

/** Candidate window only: every exact installed entry still needs its own sandbox receipt. */
function stableCandidate(version:string|null,minimum:readonly number[],major:number):boolean {
  if(!version||! /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))return false;
  const parts=version.split('.').map(Number);
  if(parts.some(part=>!Number.isSafeInteger(part))||parts[0]!==major)return false;
  for(let index=0;index<3;index++)if(parts[index]!==minimum[index])return parts[index]!>minimum[index]!;
  return true;
}
export function claudeDevelopmentReleaseSupported(version:string|null,adapterVersion:string|null,platform=process.platform,arch=process.arch) {
  return adapterVersion==='claude-write-mcp-v1'&&(platform==='darwin'&&arch==='arm64'&&stableCandidate(version,[2,1,258],2)||platform==='linux'&&arch==='x64'&&stableCandidate(version,[2,1,235],2));
}
export function codexDevelopmentReleaseSupported(version:string|null,adapterVersion:string|null,platform=process.platform,arch=process.arch) {
  return adapterVersion==='codex-file-write-v1'&&(platform==='darwin'&&arch==='arm64'&&stableCandidate(version,[0,153,4],0)||platform==='linux'&&arch==='x64'&&stableCandidate(version,[0,157,1],0));
}

/** A candidate is admitted only with exact local evidence; never trust a remote capability flag. */
export function requireDevelopmentCapability(agent:AgentRegistration) {
  const scope=agent.agentKind==='codex'?'codex_command_sandbox_v3':'claude_bash_sandbox_v1';
  if(agent.agentKind==='claude'?!claudeDevelopmentReleaseSupported(agent.probe.version,agent.probe.adapterVersion):!codexDevelopmentReleaseSupported(agent.probe.version,agent.probe.adapterVersion))
    throw new AgentRegistrationError('execution_tool_profile_unsupported');
  if(!agent.enabled||agent.probe.status!=='entry_checked')throw new AgentRegistrationError('execution_authorization_changed');
  const check=agent.sandboxCheck;
  if(!check||check.status!=='passed'||check.scope!==scope||check.registrationRevision!==agent.revision||
    check.nativeVersion!==agent.probe.version||check.adapterVersion!==agent.probe.adapterVersion||
    check.platform!==process.platform||check.arch!==process.arch||check.nodeVersion!==process.version)
    throw new AgentRegistrationError('development_sandbox_verification_required');
  try{return requireRuntimeReadRoots(agent.runtimeReadRoots??[]);}
  catch{throw new AgentRegistrationError('runtime_read_roots_changed');}
}
