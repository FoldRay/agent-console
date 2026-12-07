import type { DemoCall } from '@agent-console/contracts';
import { parseExecutionTaskRequest, optionalToolProfile, effectiveToolProfile } from '@agent-console/contracts';
import type { ExecutionDirectoryPort } from './ports.ts';
import type { ExecutionGatewayPort } from './ports.ts';
import { taskOccupiesExecution } from './demo-store.ts';
import type { DemoRun, DemoTask, DemoStore } from './demo-store.ts';
export class ExecutionRouter {
  readonly teamId: string; readonly directory: ExecutionDirectoryPort; readonly gateway: ExecutionGatewayPort;
  constructor(teamId: string, directory: ExecutionDirectoryPort, gateway: ExecutionGatewayPort) {this.teamId=teamId;this.directory=directory;this.gateway=gateway;}
  group(task: DemoTask): string {
    if(task.node.api)return 'api';
    if(task.executionTarget)return task.executionTarget.deviceId;
    if(!task.node.agentId?.startsWith('fleet-device-'))return 'legacy';
    return this.directory.get(this.teamId,task.node.agentId!)?.deviceId ?? `missing:${task.node.agentId}`;
  }
  online(group: string) { return this.gateway.online(this.teamId,group); }
  lifecycle(group: string) { return this.gateway.status(this.teamId,group).lifecycle; }
  private profileAvailable(target:{deviceId:string;toolProfile?:unknown}) {
    return !Object.hasOwn(target,'toolProfile')||this.gateway.status(this.teamId,target.deviceId).capabilities?.toolProfiles===1;
  }
  private currentGrant(target: NonNullable<DemoTask['executionTarget']>,current=this.directory.get(this.teamId,target.id)) {
    return !!current?.published && current.deviceId===target.deviceId && current.registrationId===target.registrationId
      && current.workspaceId===target.workspaceId && current.agentRevision===target.agentRevision
      && current.grantRevision===target.grantRevision && effectiveToolProfile(current.toolProfile)===effectiveToolProfile(target.toolProfile);
  }
  admissionIssue(task: DemoTask) {
    const target=task.executionTarget;
    if(!target&&!task.node.agentId?.startsWith('fleet-device-'))return null;
    const resource=this.directory.get(this.teamId,target?.id??task.node.agentId!);
    if(!resource?.published)return 'execution_resource_unavailable';
    if(target&&!this.currentGrant(target,resource))return 'execution_authorization_changed';
    if(!this.online(resource.deviceId))return 'execution_resource_unavailable';
    return this.profileAvailable(target??resource)?null:'execution_tool_profile_unsupported';
  }
  recoveryAvailable(task: DemoTask) {
    const target=task.executionTarget;
    return !!target && this.currentGrant(target) && this.profileAvailable(target) && this.gateway.status(this.teamId,target.deviceId).capabilities?.sessionRecovery===1;
  }
  resources(store?: DemoStore) {
    return this.directory.list(this.teamId).map(r=>{
      const status=this.gateway.status(this.teamId,r.deviceId);
      const occupied=!!store && [...store.runs.values()].some(run=>run.tasks.some(task=>this.group(task)===r.deviceId && taskOccupiesExecution(store,task)));
      return {...r,...status,ready:r.published && status.online && this.profileAvailable(r) && status.lifecycle?.phase==='running' && status.lifecycle.active===0 && !occupied,occupied};
    });
  }
  context(store: DemoStore, run: DemoRun, task: DemoTask) {
    if (!task.executionTarget) {
      const resource = this.directory.get(this.teamId,task.node.agentId!);
      if (!resource || !resource.published || !this.online(resource.deviceId)) throw new Error('execution_resource_unavailable');
      if(!this.profileAvailable(resource))throw new Error('execution_tool_profile_unsupported');
      const {id,deviceId,teamId,registrationId,workspaceId,agentRevision,grantRevision} = resource;
      task.executionTarget = {...optionalToolProfile(resource),id,deviceId,teamId,registrationId,workspaceId,agentRevision,grantRevision};
      store.save(run,'task.target_bound');
    }
    const target = task.executionTarget;
    if(target.teamId!==this.teamId||target.id!==task.node.agentId)throw new Error('execution_scope_mismatch');
    return {
      rpc: {
        online: () => this.online(target.deviceId),
        call: (call: DemoCall) => this.gateway.call(this.teamId,target.deviceId,parseExecutionTaskRequest({selection:{...optionalToolProfile(target),taskId:task.id,registrationId:target.registrationId,workspaceId:target.workspaceId,grantRevision:target.grantRevision},call}))
      },
      inventory: {
        agents:[{id:target.registrationId,revision:target.agentRevision,enabled:true,status:'entry_checked'}],
        workspace:{workspaceId:target.workspaceId,enabled:true},
        lifecycle:this.lifecycle(target.deviceId)
      },
      agentId:target.registrationId
    };
  }
}
