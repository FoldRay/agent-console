import {join} from 'node:path';
import {ArtifactStaging,uploadStagedArtifact} from '@agent-console/local-runtime';
import {realpathSync} from 'node:fs';
import {directoryIdentity} from '@agent-console/adapters';
import {parseExecutionRequest,sameExecutionTarget,sameHostScope,HostControlError} from '@agent-console/contracts';
import type {ExecutionTarget,ExecutionSelection,DaemonCommand} from '@agent-console/contracts';
import {ExecutionGrantError,DaemonStoreError,readTaskResult} from '@agent-console/local-runtime';
import type {DaemonStore,ExecutionTaskBinding} from '@agent-console/local-runtime';
import type {ExecutionPublication} from './execution-publication.ts';
/** Only the authenticated execution connector may supply target. Never exposed as a local management command. */
export class RemoteExecution {
  private publication:ExecutionPublication;private daemon:DaemonStore;private directory:string|undefined;
  private control:(command:DaemonCommand,guard:()=>void)=>Promise<unknown>;
  constructor(publication:ExecutionPublication,daemon:DaemonStore,control:(command:DaemonCommand,guard:()=>void)=>Promise<unknown>,directory?:string){this.directory=directory;this.publication=publication;this.daemon=daemon;this.control=control;}
  private binding(selection:ExecutionSelection,target:ExecutionTarget):ExecutionTaskBinding {
    this.publication.requireTarget(target);
    let binding=this.publication.store.task(selection.taskId);
    if(!binding||!sameExecutionTarget(binding.target,target)||JSON.stringify(binding.selection)!==JSON.stringify(selection))throw new ExecutionGrantError('execution_task_not_bound');
    if(binding.start?.recovery&&this.daemon.startReceipt(binding.start.command.commandId)?.status==='rejected'){
      this.publication.store.restorePredecessor(selection.taskId,binding.start.command.commandId);binding=this.publication.store.task(selection.taskId)!;
    }
    const local=this.daemon.workspaces.task(selection.taskId);
    if(local){
      if(local.workspaceId!==selection.workspaceId||local.sourceRef!==binding.sourceRef)throw new ExecutionGrantError('execution_scope_mismatch');
      const start=this.daemon.inspectTask(selection.taskId).start;
      if(start){const known=this.publication.store.taskForCommand(start.commandId);if(!known?.start||known.selection.taskId!==selection.taskId||!sameHostScope(start.scope,known.start.command.scope))throw new ExecutionGrantError('execution_scope_mismatch');}
    }
    return binding;
  }
  async call(target:ExecutionTarget,value:unknown):Promise<unknown>{
    const request=parseExecutionRequest(value);
    if('kind' in request){
      const {selection,call}=request;
      const guard=()=>{this.publication.require(selection.registrationId,selection.grantRevision,target,selection.workspaceId,selection.toolProfile);};
      guard();const result=await this.control(call,guard);guard();return result;
    }
    const {selection,call}=request;
    const requireGrant=()=>this.publication.require(selection.registrationId,selection.grantRevision,target,selection.workspaceId,selection.toolProfile);
    this.publication.requireTarget(target);
    if(call.operation==='workspace.prepare'){
      const grant=requireGrant();
      if(!this.publication.store.task(selection.taskId)&&this.daemon.workspaces.task(selection.taskId))throw new ExecutionGrantError('execution_task_conflict');
      this.publication.store.bindTask(selection,target,grant.agentRevision,call.payload.sourceRef);
    }
    let binding=this.binding(selection,target);
    const mutates=call.operation==='task.history.release'||call.operation==='artifacts.release'||call.operation==='task.observation.recheck'||call.operation==='workspace.prepare'||call.operation==='skills.stage'||call.operation==='submit-agent'||call.operation==='respond'&&call.payload.response.decision==='allow';
    const guard=()=>{const current=this.binding(selection,target);if(mutates)requireGrant();
      if(call.operation==='respond'){
        const local=this.daemon.inspectTask(selection.taskId).start;
        if(!current.start||!local||!sameHostScope(call.payload.response.scope,current.start.command.scope)||!sameHostScope(call.payload.response.scope,local.scope))throw new ExecutionGrantError('execution_scope_mismatch');
      }
    };
    guard();
    if(call.operation==='submit-agent'){
      const input=call.payload;
      if(binding.start&&!binding.start.recovery&&binding.start.command.commandId!==input.command.commandId){
        const priorReceipt=this.daemon.startReceipt(binding.start.command.commandId);
        if(!priorReceipt||priorReceipt.status==='rejected'){this.publication.store.restorePredecessor(selection.taskId,binding.start.command.commandId);binding=this.publication.store.task(selection.taskId)!;}
      }
      const known=this.publication.store.taskForCommand(input.command.commandId);
      if(known&&(known.selection.taskId!==selection.taskId||JSON.stringify(known.start)!==JSON.stringify(input)))throw new ExecutionGrantError('execution_start_conflict');
      if(!known){
        const scope=input.command.scope;
        if(this.daemon.startReceipt(input.command.commandId)||this.daemon.hosts().some(h=>h.scope.hostInstanceId===scope.hostInstanceId||h.scope.attemptId===scope.attemptId||h.scope.sessionBindingId===scope.sessionBindingId))throw new ExecutionGrantError('execution_start_conflict');
      }
      if(!known||!this.daemon.startReceipt(input.command.commandId)){
        if(input.recovery){try{this.daemon.verifyRecovery(input);}catch(error){if(error instanceof DaemonStoreError)throw new HostControlError(error.message);throw error;}}
        binding=this.publication.store.bindStart(selection.taskId,input);
      }
    }
    // A prepared task may not have submitted its frozen start yet. Never query the
    // global command store with an unbound ID, including during retry recovery.
    if(call.operation==='status'){
      const known=this.publication.store.taskForCommand(call.payload.commandId);
      if(!known||known.selection.taskId!==selection.taskId)return null;
    }
    if(call.operation==='task.attempts'){
      const page=this.publication.store.attempts(selection.taskId,call.payload.afterAttemptId,call.payload.limit);
      const items=page.items.map(start=>({commandId:start.command.commandId,attemptId:start.command.scope.attemptId,priorCommandId:start.recovery?.priorCommandId??null,receipt:this.daemon.startReceipt(start.command.commandId)}));
      guard();return {items,nextAfterAttemptId:page.nextAfterAttemptId};
    }
    if(call.operation==='approval'||call.operation==='respond'||(call.operation==='task.evidence'||call.operation==='task.evidence.ack'||call.operation==='task.observation.gaps'||call.operation==='task.observation.gaps.ack'||call.operation==='task.observation.recheck'||call.operation==='task.events'||call.operation==='task.events.window'||call.operation==='task.events.ack')){
      const attemptId=(call.operation==='task.evidence'||call.operation==='task.evidence.ack'||call.operation==='task.observation.gaps'||call.operation==='task.observation.gaps.ack'||call.operation==='task.observation.recheck'||call.operation==='task.events'||call.operation==='task.events.window'||call.operation==='task.events.ack')?call.payload.attemptId:call.operation==='respond'?call.payload.response.scope.attemptId:call.payload.scope.attemptId;
      const start=attemptId?this.publication.store.attempt(selection.taskId,attemptId):null,scope=start?.command.scope;
      if(!scope||this.daemon.workspaces.taskForStart(start!.command.commandId)!==selection.taskId)throw new ExecutionGrantError('execution_scope_mismatch');
      if((call.operation==='task.evidence'||call.operation==='task.evidence.ack'||call.operation==='task.observation.gaps'||call.operation==='task.observation.gaps.ack'||call.operation==='task.observation.recheck'||call.operation==='task.events'||call.operation==='task.events.window'||call.operation==='task.events.ack')){
        if(call.payload.attemptId!==scope.attemptId)throw new ExecutionGrantError('execution_scope_mismatch');
      }else if(!sameHostScope(scope,call.operation==='respond'?call.payload.response.scope:call.payload.scope))throw new ExecutionGrantError('execution_scope_mismatch');
    }
    if(call.operation==='task.history.release'||call.operation==='artifacts.release'||call.operation==='artifacts.collect'||call.operation==='artifacts.upload'){
      const start=this.publication.store.attempt(selection.taskId,call.payload.attemptId);
      if(!start||this.daemon.workspaces.taskForStart(start.command.commandId)!==selection.taskId)throw new ExecutionGrantError('execution_scope_mismatch');
    }
    if(call.operation==='artifacts.upload'){if(!call.payload.uploadPath.startsWith('/artifact-uploads/'+target.teamId+'/'))throw new ExecutionGrantError('execution_scope_mismatch');if(!this.directory)throw new HostControlError('unsupported_operation');return uploadStagedArtifact(new ArtifactStaging(join(realpathSync(this.directory),'artifact-staging')),call.payload,target.origin,guard);}
    if(call.operation==='artifact'){
      const task=this.daemon.workspaces.task(selection.taskId);
      if(!task||task.phase!=='ready')throw new HostControlError('task_workspace_not_ready');
      const root=binding.preparedRoot;
      if(!root||task.directory!==root.directory||realpathSync(root.directory)!==root.directory||directoryIdentity(root.directory)!==root.identity)throw new ExecutionGrantError('execution_workspace_changed');
      return readTaskResult(task.directory);
    }
    let result:unknown;
    try{result=await this.control(call,guard);}
    finally{
      if(call.operation==='submit-agent'){
        const receipt=this.daemon.startReceipt(call.payload.command.commandId);
        if(call.payload.recovery?(!receipt||receipt.status==='rejected'):receipt?.status==='rejected')this.publication.store.restorePredecessor(selection.taskId,call.payload.command.commandId);
      }
    }
    // Recheck after async Git preparation, admission or queue wait before returning data.
    guard();
    if(call.operation==='workspace.prepare'){const task=this.daemon.workspaces.task(selection.taskId);if(task?.phase==='ready'){const directory=realpathSync(task.directory);if(directory!==task.directory)throw new ExecutionGrantError('execution_workspace_changed');this.publication.store.pinWorkspace(selection.taskId,directory,directoryIdentity(directory));}}
    return result;
  }
}
