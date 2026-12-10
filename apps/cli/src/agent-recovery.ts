import {sameExecutionTarget} from '@agent-console/contracts';
import type {DaemonCommand,ExecutionTarget,ToolProfile} from '@agent-console/contracts';
import {claudeDevelopmentReleaseSupported,codexDevelopmentReleaseSupported,requireDevelopmentCapability} from '@agent-console/local-runtime';
import type {AgentRegistration} from '@agent-console/local-runtime';
import {ServiceError} from '@agent-console/local-runtime/service-error';
import {codexHookConfig} from './codex-hook.ts';
import {CliFailure} from './errors.ts';
import {workspaceTerminalStatus, type TerminalStatus} from './terminal.ts';

type Grant={registrationId:string;agentRevision:number;revision:number;enabled:boolean;diagnostic:string|null;workspaceIds:string[];toolProfile?:ToolProfile;interactiveTerminal?:true;target:ExecutionTarget};
type Observation=Omit<Grant,'target'|'toolProfile'>&{includeTitles:boolean;codexHooks?:boolean};
type Runtime={revision:number;status:string;roots:{path:string;kind:string;status:string}[]};
type Platform={state:string;origin?:string;device?:{id:string;teamId:string;ownerSubject:string};execution?:{catalogAcknowledged?:boolean;acknowledgedAgents?:{registrationId:string;agentRevision:number;grantRevision:number}[]}};
export interface RecoveryOptions {apply?:boolean;refreshRuntime?:boolean;terminal?:boolean;execution?:boolean;observation?:boolean;allowModel?:boolean;model?:string}
export interface RecoveryTransport {request:(command:DaemonCommand)=>Promise<unknown>}
/** Reuse local control operations. Never store native arguments or retry an uncertain mutation. */
export async function recoverAgent(directory:string,id:string,options:RecoveryOptions,transport:RecoveryTransport){
 let stage='inspect';
 const request=async<T>(command:DaemonCommand)=>await transport.request(command) as T;
 const getAgent=()=>request<AgentRegistration>({operation:'agent.get',payload:{registrationId:id}});
 const getRuntime=()=>request<Runtime>({operation:'agent.runtime.inspect',payload:{registrationId:id}});
 const execution=async()=>(await request<Grant[]>({operation:'execution.list',payload:{}})).find(g=>g.registrationId===id);
 const personal = async () => {
   try {
     return await request<TerminalStatus>({operation:'terminal.list',payload:{}});
   } catch (error) {
     if (!options.terminal && error instanceof CliFailure && error.message === 'personal_terminal_unsupported') return;
     throw error;
   }
 };
 const observation=async()=>(await request<Observation[]>({operation:'observation.list',payload:{}})).find(g=>g.registrationId===id);
 const platform=()=>request<Platform>({operation:'platform.status',payload:{}});
 const target=(p:Platform):ExecutionTarget|null=>p.state==='paired'&&p.origin&&p.device?{origin:p.origin,deviceId:p.device.id,teamId:p.device.teamId,ownerSubject:p.device.ownerSubject}:null;
 function fail(code:string):never {throw new ServiceError(code,6,{stage,registrationId:id,nextAction:'Inspect the current state and run agents recover again; no failed write was retried.'});};
 const idle=async()=>{const state=await request<{active:number;phase:string}>({operation:'daemon.lifecycle',payload:{}});if(state.active!==0||state.phase!=='running')fail('agent_recovery_requires_idle');};
 const eligible=(a:AgentRegistration)=>(a.agentKind==='codex'?codexDevelopmentReleaseSupported:claudeDevelopmentReleaseSupported)(a.probe.version,a.probe.adapterVersion);
 const proved=(a:AgentRegistration)=>{try{requireDevelopmentCapability(a);return true;}catch{return false;}};
 const sameScope=(a:{workspaceIds:string[]},b:{workspaceIds:string[]})=>JSON.stringify([...a.workspaceIds].sort())===JSON.stringify([...b.workspaceIds].sort());
 try{
  let agent=await getAgent(),runtime=await getRuntime();
  const priorExecution=await execution(),priorObservation=await observation(),priorTarget=target(await platform());
  const before = await personal();
  const priorPersonal = before?.grants.find(g=>g.registrationId===id);
  const ownerOnly = priorPersonal && !priorExecution?.enabled &&
    (priorPersonal.enabled || priorPersonal.diagnostic === 'execution_authorization_changed');
  if (options.terminal && (options.execution || options.observation || options.refreshRuntime || options.allowModel)) fail('terminal_scope_conflict');
  if (options.terminal || (ownerOnly && !options.execution && !options.observation)) {
    if (!priorPersonal || !ownerOnly) fail('agent_recovery_terminal_not_restorable');
    if (!agent.enabled || agent.removal) fail('agent_recovery_registration_disabled');
    if (!priorTarget || !sameExecutionTarget(priorPersonal.target,priorTarget)) fail('agent_recovery_target_changed');
    const followsCommand = before?.personalEntryPolicy === 'registered_command';
    if (followsCommand && priorPersonal.enabled) {
      const {revision,workspaceIds,enabled} = priorPersonal;
      return {state:'local_authorized',registrationId:id,revision:agent.revision,nativeVersion:agent.probe.version,
        terminal:{revision,workspaceIds,enabled},modelConsentRequired:false,steps:[],
        nextAction:workspaceIds.map(workspace=>workspace+' · '+workspaceTerminalStatus(before,id,workspace,directory)).join('\n')};
    }
    if (!options.apply) return {
      state:'plan',registrationId:id,agentKind:agent.agentKind,revision:agent.revision,nativeVersion:agent.probe.version,
      terminal:{revision:priorPersonal.revision,workspaceIds:priorPersonal.workspaceIds,enabled:priorPersonal.enabled},
      modelConsentRequired:false,steps:followsCommand?['restore_personal_terminal']:['refresh_entry','restore_personal_terminal'],
      nextAction:'在原命令后加 --apply --terminal，仅恢复个人终端。',
    };
    if (!options.terminal) fail('agent_recovery_terminal_required');
    if (!followsCommand) {
      await idle();stage='refresh';
      agent=await request<AgentRegistration>({operation:'agent.refresh',payload:{registrationId:id,expectedRevision:agent.revision}});
      if (agent.probe.status!=='entry_checked') fail('agent_recovery_entry_unavailable');
    }
    stage='terminal';
    const current = (await personal())?.grants.find(g=>g.registrationId===id);
    // Refresh may invalidate the old grant once. Any other revision change is a separate decision.
    const invalidated = priorPersonal.enabled && priorPersonal.agentRevision !== agent.revision;
    if (!current || current.revision !== priorPersonal.revision + Number(invalidated) ||
        current.agentRevision !== priorPersonal.agentRevision || !sameScope(current,priorPersonal) ||
        !sameExecutionTarget(current.target,priorTarget) ||
        (!current.enabled && current.diagnostic !== 'execution_authorization_changed')) fail('agent_recovery_authorization_changed');
    const grant = await request<Grant>({operation:'terminal.authorize',payload:{registrationId:id,
      agentRevision:agent.revision,expectedRevision:current.revision,expectedTarget:priorTarget,workspaceIds:priorPersonal.workspaceIds}});
    return {state:'local_authorized',registrationId:id,revision:agent.revision,nativeVersion:agent.probe.version,
      terminal:{revision:grant.revision,workspaceIds:grant.workspaceIds,enabled:grant.enabled}};
  }
  if (options.execution && ownerOnly) fail('agent_recovery_terminal_required');
  const summary=()=>({registrationId:id,agentKind:agent.agentKind,revision:agent.revision,nativeVersion:agent.probe.version,candidate:eligible(agent),sandboxVerified:proved(agent),runtimePaths:runtime.roots,
   execution:priorExecution?{revision:priorExecution.revision,enabled:priorExecution.enabled,diagnostic:priorExecution.diagnostic,workspaceIds:priorExecution.workspaceIds,toolProfile:priorExecution.toolProfile??'fixed_files_v1',interactiveTerminal:!!priorExecution.interactiveTerminal}:null,
   observation:priorObservation?{revision:priorObservation.revision,enabled:priorObservation.enabled,diagnostic:priorObservation.diagnostic,workspaceIds:priorObservation.workspaceIds,includeTitles:priorObservation.includeTitles,codexHooks:!!priorObservation.codexHooks}:null});
  if(!options.apply)return {state:'plan',...summary(),steps:['refresh_entry','refresh_changed_runtime_with_consent','verify_current_sandbox','restore_selected_existing_grants','check_publication'],modelConsentRequired:agent.agentKind==='claude'&&!proved(agent),nativeHookTrustRequired:!!priorObservation?.codexHooks,
    ...(priorExecution?.interactiveTerminal && (priorExecution.enabled || priorExecution.diagnostic==='execution_authorization_changed') &&
        {nextAction:'在原命令后加 --apply --execution 会同时恢复任务和终端权限。'})};
  if(!agent.enabled||agent.removal)fail('agent_recovery_registration_disabled');
  if(options.execution&&(!priorExecution||!priorExecution.enabled&&priorExecution.diagnostic!=='execution_authorization_changed'))fail('agent_recovery_execution_not_restorable');
  if(options.observation&&(!priorObservation||!priorObservation.enabled&&priorObservation.diagnostic!=='observation_authorization_changed'))fail('agent_recovery_observation_not_restorable');
  if(options.observation&&agent.agentKind==='codex'&&!priorObservation?.codexHooks)fail('agent_recovery_socket_requires_configuration');
  if(options.execution&&(!priorTarget||!sameExecutionTarget(priorExecution!.target,priorTarget)))fail('agent_recovery_target_changed');
  await idle();stage='refresh';
  agent=await request<AgentRegistration>({operation:'agent.refresh',payload:{registrationId:id,expectedRevision:agent.revision}});
  if(agent.probe.status!=='entry_checked'||!eligible(agent))fail('agent_recovery_version_unsupported');
  runtime=await getRuntime();
  if(runtime.revision!==agent.revision)fail('agent_recovery_registration_changed');
  if(runtime.status==='changed'){
   stage='runtime';if(!options.refreshRuntime)fail('agent_recovery_runtime_consent_required');
   await idle();const configured=await request<Runtime>({operation:'agent.runtime.configure',payload:{registrationId:id,expectedRevision:agent.revision,readPaths:runtime.roots.map(r=>r.path)}});
   agent=await getAgent();if(agent.revision!==configured.revision)fail('agent_recovery_registration_changed');runtime=await getRuntime();
  }
  if(!proved(agent)){
   stage='sandbox';if(agent.agentKind==='claude'&&!options.allowModel)fail('sandbox_probe_model_consent_required');
   const environment=await request<{status:string}>({operation:'agent.environment',payload:{registrationId:id}});if(environment.status==='action_required')fail('agent_environment_action_required');
   await idle();agent=await request<AgentRegistration>({operation:'agent.verify-sandbox',payload:{registrationId:id,expectedRevision:agent.revision,...(options.allowModel?{allowModel:true}:{}),...(options.model?{model:options.model}:{})}});
   if(!proved(agent))fail('agent_sandbox_check_failed');
  }
  let resultExecution:Grant|undefined;
  if(options.execution){
   stage='execution';await idle();const current=await execution(),old=priorExecution!;
   if(!current||!sameScope(current,old)||current.interactiveTerminal!==old.interactiveTerminal||(current.toolProfile??'fixed_files_v1')!==(old.toolProfile??'fixed_files_v1')||!sameExecutionTarget(current.target,old.target)||!current.enabled&&current.diagnostic!=='execution_authorization_changed')fail('agent_recovery_authorization_changed');
   if(current.enabled&&current.agentRevision===agent.revision)resultExecution=current;
   else resultExecution=await request<Grant>({operation:'execution.authorize',payload:{registrationId:id,agentRevision:agent.revision,expectedRevision:current.revision,workspaceIds:old.workspaceIds,toolProfile:old.toolProfile??'fixed_files_v1',...(old.interactiveTerminal && {interactiveTerminal:true}),expectedTarget:old.target}});
  }
  let resultObservation:Observation|undefined;
  if(options.observation){
   stage='observation';await idle();let current=await observation();const old=priorObservation!;
   if(!current||!sameScope(current,old)||current.includeTitles!==old.includeTitles||!!current.codexHooks!==!!old.codexHooks||!current.enabled&&current.diagnostic!=='observation_authorization_changed')fail('agent_recovery_authorization_changed');
   if(!current.enabled||current.agentRevision!==agent.revision)current=await request<Observation>({operation:'observation.enable',payload:{registrationId:id,agentRevision:agent.revision,expectedRevision:current.revision,workspaceIds:old.workspaceIds,includeTitles:old.includeTitles,...(old.codexHooks?{codexHooks:true}:{})}});
   resultObservation=current;
  }
  stage='publication';const p=await platform(),currentTarget=target(p);
  if(resultExecution&&(!priorTarget||!currentTarget||!sameExecutionTarget(priorTarget,currentTarget)))fail('agent_recovery_target_changed');
  const acknowledged=!!resultExecution&&!!p.execution?.catalogAcknowledged&&p.execution.acknowledgedAgents?.some(a=>a.registrationId===id&&a.agentRevision===agent.revision&&a.grantRevision===resultExecution.revision)===true;
  const hooks=resultObservation?.codexHooks?codexHookConfig(directory,id,resultObservation.revision):undefined;
  return {state:hooks?'awaiting_hook_trust':resultExecution&&!acknowledged?'awaiting_publication':'local_verified',registrationId:id,revision:agent.revision,nativeVersion:agent.probe.version,sandboxVerified:true,executionRevision:resultExecution?.revision,executionAcknowledged:acknowledged,observationRevision:resultObservation?.revision,...(hooks?{hooks,nextAction:'Merge the generated Fleet event group into native hooks.json, preserve other hooks, then review and trust it in Codex /hooks.'}:{})};
 }catch(error){
  if(error instanceof ServiceError)throw error;
  const code=error instanceof Error&&/^[a-z][a-z0-9_]{1,100}$/.test(error.message)?error.message:'agent_recovery_failed';
  throw new ServiceError(code,6,{stage,registrationId:id,nextAction:'Inspect current revisions before retrying; no failed write was repeated.'});
 }
}
