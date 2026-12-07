import {CodexHookObservation} from './codex-hook-observation.ts';
import type {CodexObservationHook, LocalConversationRef, LocalConversationReader} from '@agent-console/contracts';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { observeAgentSessions, readObservationConversation, directoryIdentity, pinCodexObservationEndpoint } from '@agent-console/adapters';
import { ObservationStore, ObservationError, publicObservationGrant } from '@agent-console/local-runtime';
import type { DaemonStore, ObservationGrant, ObservationTarget } from '@agent-console/local-runtime';
import { TASK_OBSERVATION_MAX_BYTES } from '@agent-console/contracts';
import type { ObservationEnable, PublishedObservationGrant, PublishedObservationSample } from '@agent-console/contracts';

export interface LocalConversationAccess extends ObservationTarget {
  profiles: {registrationId:string; workspaceId:string; grantRevision:number; directory:string}[];
}

/** Independent, bounded polling. These methods are deliberately absent from remote DemoCall. */
export class SessionObservation {
  readonly store: ObservationStore;
  private hooks:CodexHookObservation;
  private daemon: DaemonStore;
  private stopped=false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running=new Map<string,{controller:AbortController;done:Promise<void>}>();
  private schedule=new Map<string,{at:number;failures:number}>();
  constructor(directory: string, daemon: DaemonStore) {this.store=new ObservationStore(join(directory,'observations.sqlite'));this.daemon=daemon;this.hooks=new CodexHookObservation(this.store);}
  enable(input: ObservationEnable) {
    const agent=this.daemon.agents.get(input.registrationId);
    if(!agent.enabled||agent.revision!==input.agentRevision||agent.probe.status!=='entry_checked')throw new ObservationError('observation_authorization_changed');
    const roots=input.workspaceIds.map(workspaceId=>{
      if(!agent.workspaceIds.includes(workspaceId))throw new ObservationError('observation_workspace_denied');
      const grant=this.daemon.workspaces.grant(workspaceId);
      if(!grant.enabled)throw new ObservationError('observation_workspace_denied');
      try {const directory=realpathSync(grant.repository);if(directory!==grant.repository)throw new Error();return {workspaceId,directory,identity:directoryIdentity(directory)};}
      catch {throw new ObservationError('observation_root_changed');}
    });
    if(input.codexHooks&&agent.agentKind!=='codex')throw new ObservationError('observation_endpoint_unsupported');
    let endpoint;
    if(input.codexSocketPath){if(agent.agentKind!=='codex')throw new ObservationError('observation_endpoint_unsupported');try{endpoint=pinCodexObservationEndpoint(input.codexSocketPath);}catch(error){const code=error instanceof Error?error.message:'';throw new ObservationError(/^observation_endpoint_[a-z_]+$/.test(code)?code:'observation_endpoint_unavailable');}}
    const grant=this.store.enable(input,roots,endpoint);
    this.running.get(input.registrationId)?.controller.abort();this.schedule.delete(input.registrationId);
    this.pump();return publicObservationGrant(grant);
  }
  hook(id:string,revision:number,event:CodexObservationHook){
    this.reconcile();const grant=this.store.get(id);
    if(!grant?.enabled||!grant.codexHooks||grant.revision!==revision||!this.valid(grant))throw new ObservationError('observation_authorization_changed');
    this.hooks.accept(grant,event);this.schedule.delete(id);this.pump();return {accepted:true};
  }
  disable(id: string) { const grant=this.store.disable(id);this.running.get(id)?.controller.abort();this.schedule.delete(id);return publicObservationGrant(grant); }
  publish(id:string,revision:number,target:ObservationTarget){
    this.reconcile();const grant=this.store.get(id);
    if(!grant?.enabled||!this.valid(grant))throw new ObservationError('observation_authorization_changed');
    const agent=this.daemon.agents.get(id);
    if(agent.agentKind!=='codex'&&agent.agentKind!=='claude')throw new ObservationError('observation_authorization_changed');
    const next=this.store.publish(id,revision,target,agent.agentKind);this.running.get(id)?.controller.abort();this.schedule.delete(id);this.pump();return publicObservationGrant(next);
  }
  unpublish(id:string,revision:number){const next=this.store.unpublish(id,revision);this.running.get(id)?.controller.abort();this.schedule.delete(id);this.pump();return publicObservationGrant(next);}
  publication(target:ObservationTarget):{grants:PublishedObservationGrant[];samples:PublishedObservationSample[]}{
    this.reconcile();const grants:PublishedObservationGrant[]=[],samples:PublishedObservationSample[]=[];
    for(const grant of this.store.all()){
      const p=grant.publication;
      if(!p||p.deviceId!==target.deviceId||p.teamId!==target.teamId||p.ownerSubject!==target.ownerSubject||p.origin!==target.origin)continue;
      const enabled=grant.enabled&&p.enabled;
      grants.push({registrationId:grant.registrationId,providerId:p.providerId,revision:grant.revision,enabled,workspaceIds:enabled?grant.workspaceIds:[],includeTitles:enabled&&grant.includeTitles});
      if(enabled){const sample=this.store.publicationSample(grant);if(sample){
        if(Buffer.byteLength(JSON.stringify(sample))+256>TASK_OBSERVATION_MAX_BYTES)samples.push({registrationId:sample.registrationId,grantRevision:sample.grantRevision,sampleSeq:sample.sampleSeq,capturedAt:sample.capturedAt,health:'error',diagnostic:'observation_output_limit'});
        else samples.push(sample);
      }}
    }
    return{grants,samples};
  }
  localConversationReader(access:LocalConversationAccess, paired:()=>ObservationTarget|null):LocalConversationReader {
    const profiles=access.profiles.map(p=>{
      const directory=realpathSync(p.directory);
      return {...p,directory,identity:directoryIdentity(directory)};
    });
    const matchesTarget=(target:ObservationTarget|null|undefined)=>target?.origin===access.origin &&
      target.deviceId===access.deviceId && target.teamId===access.teamId && target.ownerSubject===access.ownerSubject;
    const resolve=(ref:LocalConversationRef)=>{
      if(this.stopped || !matchesTarget(ref) || !matchesTarget(paired()))return;
      const profile=profiles.find(p=>p.registrationId===ref.registrationId && p.workspaceId===ref.workspaceId && p.grantRevision===ref.grantRevision);
      const grant=this.store.get(ref.registrationId);
      if(!profile || !grant?.enabled || grant.revision!==ref.grantRevision || !grant.publication?.enabled ||
        !matchesTarget(grant.publication) || grant.publication.providerId!==ref.providerId || !this.valid(grant))return;
      const root=grant.roots.find(r=>r.workspaceId===ref.workspaceId);
      if(root && realpathSync(profile.directory)===profile.directory && directoryIdentity(profile.directory)===profile.identity)return {profile,root};
    };
    const scopeFor=(ref:LocalConversationRef)=>{
      try {return resolve(ref);} catch {return undefined;}
    };
    return {
      authorized:ref=>!!scopeFor(ref),
      read:async ref=>{
        const scope=scopeFor(ref);
        if(scope)return readObservationConversation(scope.profile.directory,scope.root.directory,ref);
      },
    };
  }
  private valid(grant: ObservationGrant): boolean {
    try {
      const agent=this.daemon.agents.get(grant.registrationId);
      if(!agent.enabled||agent.revision!==grant.agentRevision||agent.probe.status!=='entry_checked')return false;
      return grant.roots.every(root=>{
        const workspace=this.daemon.workspaces.grant(root.workspaceId);
        return agent.workspaceIds.includes(root.workspaceId)&&workspace.enabled&&workspace.repository===root.directory&&realpathSync(root.directory)===root.directory&&directoryIdentity(root.directory)===root.identity;
      });
    } catch{return false;}
  }
  reconcile() {
    for(const grant of this.store.all())if(grant.enabled&&!this.valid(grant)){
      this.store.disable(grant.registrationId,'observation_authorization_changed');this.running.get(grant.registrationId)?.controller.abort();this.schedule.delete(grant.registrationId);
    }
  }
  list(){this.reconcile();return this.store.all().map(publicObservationGrant);}
  inspect(id: string, after: string|null, limit: number){this.reconcile();return this.store.inspect(id,after,limit);}
  start(){this.pump();}
  private pump() {
    if(this.stopped)return;
    clearTimeout(this.timer);this.reconcile();
    for(const grant of this.store.all()){
      if(this.running.size>=2)break;
      if(!grant.enabled||this.running.has(grant.registrationId)||(this.schedule.get(grant.registrationId)?.at??0)>Date.now())continue;
      const controller=new AbortController();
      // Schedule after inserting the in-flight entry; immediate unsupported results still serialize.
      const done=Promise.resolve().then(()=>this.collect(grant,controller.signal)).catch(()=>{
        if(!this.stopped)this.schedule.set(grant.registrationId,{at:Date.now()+60000,failures:6});
      }).finally(()=>this.running.delete(grant.registrationId));
      this.running.set(grant.registrationId,{controller,done});
    }
    this.timer=setTimeout(()=>this.pump(),1000);
  }
  private async collect(grant: ObservationGrant, signal: AbortSignal) {
    const agent=this.daemon.agents.get(grant.registrationId);
    const result=grant.codexHooks?{health:'ok' as const,diagnostic:null,capturedAt:new Date().toISOString(),sessions:this.hooks.sessions(grant)}:await observeAgentSessions({kind:agent.agentKind,command:agent.nativeCommand,roots:grant.roots,includeTitles:grant.includeTitles,signal,...(grant.codexEndpoint?{codexEndpoint:grant.codexEndpoint}:{})});
    if(this.stopped||signal.aborted)return;
    const current=this.store.get(grant.registrationId);
    if(!current?.enabled||current.revision!==grant.revision)return;
    if(!this.valid(current)){this.reconcile();return;}
    this.store.commit(grant.registrationId,grant.revision,result);
    const failures=result.health==='ok'?0:Math.min(6,(this.schedule.get(grant.registrationId)?.failures??0)+1);
    this.schedule.set(grant.registrationId,{at:Date.now()+(failures?Math.min(60000,5000*2**failures):5000),failures});
  }
  async close(){this.stopped=true;clearTimeout(this.timer);for(const task of this.running.values())task.controller.abort();await Promise.all([...this.running.values()].map(task=>task.done));this.store.close();}
}
