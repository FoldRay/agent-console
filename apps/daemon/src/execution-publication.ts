import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { directoryIdentity } from '@agent-console/adapters';
import { isTerminalAgentKind, parseExecutionAuthorize, parseTerminalAuthorize, sameExecutionTarget, optionalToolProfile, effectiveToolProfile } from '@agent-console/contracts';
import type { ExecutionAuthorize, ExecutionTarget, TerminalAuthorize, ToolProfile } from '@agent-console/contracts';
import { ExecutionGrantStore, ExecutionGrantError, executionGrantView, requireDevelopmentCapability } from '@agent-console/local-runtime';
import type { DaemonStore, ExecutionGrant } from '@agent-console/local-runtime';
import type { PlatformPairing } from './platform-pairing.ts';

function personalView(grant: ExecutionGrant) {
  return {...executionGrantView(grant), scope: 'personal_terminal' as const};
}

/** Explicit per-Agent execution authorization, separate from independent session observation. */
export class ExecutionPublication {
  readonly store:ExecutionGrantStore;
  private daemon:DaemonStore;private platform:Pick<PlatformPairing,'credential'>;
  constructor(directory:string,daemon:DaemonStore,platform:Pick<PlatformPairing,'credential'>){this.store=new ExecutionGrantStore(join(directory,'execution-grants.sqlite'));this.daemon=daemon;this.platform=platform;}
  private target(requireUnexpired=false):ExecutionTarget|null {
    const credential=this.platform.credential();
    if(!credential||requireUnexpired&&Date.parse(credential.device.expiresAt)<=Date.now())return null;
    const {origin,device}=credential;return {origin,deviceId:device.id,teamId:device.teamId,ownerSubject:device.ownerSubject};
  }
  authorize(raw:ExecutionAuthorize){
    const input=parseExecutionAuthorize(raw);
    const {target, roots}=this.checkAuthorization(input);
    return executionGrantView(this.store.authorize(input,target,roots));
  }
  authorizeTerminal(raw: TerminalAuthorize) {
    const input = {...parseTerminalAuthorize(raw), interactiveTerminal: true as const};
    const {target, roots} = this.checkAuthorization(input, true);
    const old = this.store.personal.get(input.registrationId);
    if (old?.diagnostic === 'execution_authorization_changed') {
      for (const root of roots) {
        const prior = old.roots.find(r => r.workspaceId === root.workspaceId);
        if (prior && (root.identity !== prior.identity || root.grantIdentity !== prior.grantIdentity ||
            root.directory !== prior.directory)) throw new ExecutionGrantError('execution_root_changed');
      }
    }
    // Repeating an identical owner grant must not orphan its tmux instances.
    if (old?.enabled && old.revision === input.expectedRevision &&
        JSON.stringify(old.workspaceIds) === JSON.stringify(input.workspaceIds)) return personalView(old);
    return personalView(this.store.personal.authorize(input, target, roots));
  }
  private checkAuthorization(input: ExecutionAuthorize, personal = false) {
    this.reconcile();
    const target=this.target(true);if(!target)throw new ExecutionGrantError('platform_pairing_required');
    if(input.expectedTarget&&!sameExecutionTarget(input.expectedTarget,target))throw new ExecutionGrantError('execution_authorization_changed');
    const agent=this.daemon.agents.get(input.registrationId);
    if(!agent.enabled||agent.removal||agent.revision!==input.agentRevision||(!personal&&agent.probe.status!=='entry_checked'))throw new ExecutionGrantError('execution_authorization_changed');
    if(input.interactiveTerminal && (!isTerminalAgentKind(agent.agentKind)||process.platform==='win32'))throw new ExecutionGrantError('terminal_unsupported');
    if(effectiveToolProfile(input.toolProfile)==='workspace_development_v1')requireDevelopmentCapability(agent);
    const roots=input.workspaceIds.map(workspaceId=>{
      if(!agent.workspaceIds.includes(workspaceId))throw new ExecutionGrantError('execution_workspace_denied');
      const workspace=this.daemon.workspaces.grant(workspaceId);
      if(!workspace.enabled)throw new ExecutionGrantError('execution_workspace_denied');
      try{const directory=realpathSync(workspace.repository);if(directory!==workspace.repository)throw Error();return {workspaceId,directory,identity:directoryIdentity(directory),grantIdentity:workspace.identity};}
      catch{throw new ExecutionGrantError('execution_root_changed');}
    });
    return {target, roots};
  }
  private valid(grant:ExecutionGrant,target:ExecutionTarget|null, personal=false):boolean {
    if(!target||!sameExecutionTarget(grant.target,target))return false;
    try{
      const agent=this.daemon.agents.get(grant.registrationId);
      if(personal) {
        if(!this.daemon.agents.permitsPersonalTerminal(agent,grant.agentRevision))return false;
      } else if(!agent.enabled||agent.revision!==grant.agentRevision||agent.probe.status!=='entry_checked')return false;
      if(effectiveToolProfile(grant.toolProfile)==='workspace_development_v1')requireDevelopmentCapability(agent);
      return grant.roots.every(root=>{const workspace=this.daemon.workspaces.grant(root.workspaceId);return agent.workspaceIds.includes(root.workspaceId)&&workspace.enabled&&workspace.identity===root.grantIdentity&&workspace.repository===root.directory&&realpathSync(root.directory)===root.directory&&directoryIdentity(root.directory)===root.identity;});
    }catch{return false;}
  }
  reconcile(){
    const target=this.target();
    for(const grant of this.store.all())if(grant.enabled&&!this.valid(grant,target))this.store.revoke(grant.registrationId,grant.revision,'execution_authorization_changed');
    for (const grant of this.store.personal.all()) {
      if (grant.enabled && (!this.valid(grant,target,true) || this.store.get(grant.registrationId)?.enabled))
        this.store.personal.revoke(grant.registrationId,grant.revision,'execution_authorization_changed');
    }
  }
  revoke(id:string,revision:number){this.reconcile();return executionGrantView(this.store.revoke(id,revision));}
  list(){this.reconcile();return this.store.all().map(executionGrantView);}
  listPersonal(){this.reconcile();return this.store.personal.all().map(personalView);}
  revokeTerminal(id:string,revision:number){this.reconcile();return personalView(this.store.personal.revoke(id,revision));}
  /** Used at each future remote execution admission; a stale directory never grants authority. */
  require(id:string,revision:number,target:ExecutionTarget,workspaceId:string,toolProfile?:ToolProfile):ExecutionGrant {
    this.reconcile();const current=this.target(true),grant=this.store.get(id);
    if(!current||!sameExecutionTarget(current,target)||!grant?.enabled||grant.revision!==revision||!sameExecutionTarget(grant.target,target))throw new ExecutionGrantError('execution_authorization_changed');
    if(!grant.workspaceIds.includes(workspaceId))throw new ExecutionGrantError('execution_workspace_denied');
    if(effectiveToolProfile(grant.toolProfile)!==effectiveToolProfile(toolProfile))throw new ExecutionGrantError('execution_tool_profile_mismatch');
    return grant;
  }
  /** Keep an empty catalog connected after removal, including registrations with no tasks. */
  hasWithdrawals(target:ExecutionTarget):boolean {
    return this.store.all().some(grant=>sameExecutionTarget(grant.target,target)&&!!this.daemon.agents.get(grant.registrationId).removal);
  }
  wasPublishedHere(id:string):boolean {
    const target=this.target(),grant=this.store.get(id);
    return !!target&&!!grant&&sameExecutionTarget(grant.target,target);
  }
  terminalGrants(target:ExecutionTarget){
    this.requireTarget(target);
    this.reconcile();
    return [ ...this.store.all().map(grant=>({...grant,personal:false})),
      ...this.store.personal.all().map(grant=>({...grant,personal:true})) ]
      .filter(grant=>grant.enabled && grant.interactiveTerminal);
  }
  requireTerminal(id:string, revision:number, target:ExecutionTarget, workspaceId:string, personal:boolean) {
    this.requireTarget(target);
    const grant = (personal ? this.store.personal : this.store).get(id);
    if (!grant?.enabled || !grant.interactiveTerminal || grant.revision !== revision ||
        !grant.workspaceIds.includes(workspaceId) || !this.valid(grant,target,personal) ||
        (personal && this.store.get(id)?.enabled)) throw new ExecutionGrantError('terminal_denied');
    return grant;
  }
  catalog(target:ExecutionTarget){this.reconcile();return this.snapshot(target);}
  /** Read-only projection; stale grants disappear without changing the authorization journal. */
  snapshot(target:ExecutionTarget){
    this.requireTarget(target);
    return this.store.all().filter(g=>g.enabled&&sameExecutionTarget(g.target,target)&&this.valid(g,target)).map(g=>{const agent=this.daemon.agents.get(g.registrationId);return {...optionalToolProfile(g),registrationId:g.registrationId,agentRevision:g.agentRevision,grantRevision:g.revision,kind:agent.agentKind,version:agent.probe.version,workspaceIds:g.workspaceIds};});
  }
  requireTarget(target:ExecutionTarget){const current=this.target(true);if(!current||!sameExecutionTarget(current,target))throw new ExecutionGrantError('execution_scope_mismatch');}
  verifyStart(commandId:string){const binding=this.store.taskForCommand(commandId);if(binding)this.require(binding.selection.registrationId,binding.selection.grantRevision,binding.target,binding.selection.workspaceId,binding.selection.toolProfile);}
  close(){this.store.close();}
}
