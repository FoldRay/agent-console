import {sameExecutionTarget} from '@agent-console/contracts';
import type {DaemonCommand, DeviceSummary, ExecutionTarget} from '@agent-console/contracts';
import type {AgentRegistration, ExecutionGrant} from '@agent-console/local-runtime';
import {CliFailure} from './errors.ts';
import {display} from './setup-output.ts';

type Request = (command: DaemonCommand) => Promise<unknown>;
type Grant = Omit<ExecutionGrant, 'roots'> & {scope:'personal_terminal'};
interface Status {
  grants: Grant[];
  transport: {connected:boolean; sent:{registrationId:string;workspaceId:string;unavailable?:string}[]};
}

export async function authorizeTerminal(id:string, request:Request, options:{
  workspaces?:string[] | undefined; revision?:number | undefined; interactive:boolean;
}) {
  const agent = await request({operation:'agent.get',payload:{registrationId:id}}) as AgentRegistration;
  const status = await request({operation:'terminal.list',payload:{}}) as Status;
  const p = await request({operation:'platform.status',payload:{}}) as {origin:string;device:DeviceSummary;state:string};
  if (p.state !== 'paired' || !p.device) throw new CliFailure('platform_pairing_required', 2);
  const target: ExecutionTarget = {origin:p.origin,teamId:p.device.teamId,deviceId:p.device.id,ownerSubject:p.device.ownerSubject};
  let workspaceIds = options.workspaces;
  if (!workspaceIds && agent.workspaceIds.length === 1) workspaceIds = agent.workspaceIds;
  if (!workspaceIds) {
    if (!options.interactive) throw new CliFailure('terminal_workspace_required', 2);
    const ui = await (await import('./setup-wizard.ts')).terminalWizardUI();
    workspaceIds = await ui.many('允许打开个人终端的工作区（空格选择，回车完成）',
      agent.workspaceIds.map(value=>({value,name:display(value)})));
  }
  workspaceIds = [...new Set(workspaceIds)].sort();
  const prior = status.grants.find(g=>g.registrationId===id);
  if (prior && options.revision===undefined && (!prior.enabled || !sameExecutionTarget(prior.target,target) ||
      prior.agentRevision!==agent.revision || JSON.stringify(prior.workspaceIds)!==JSON.stringify(workspaceIds))) {
    throw new CliFailure('terminal_revision_required', 2);
  }
  return request({operation:'terminal.authorize',payload:{registrationId:id,agentRevision:agent.revision,
    expectedTarget:target,expectedRevision:options.revision??prior?.revision??0,workspaceIds}});
}

export async function revokeTerminal(id:string,request:Request) {
  const {grants} = await request({operation:'terminal.list',payload:{}}) as Status;
  const prior = grants.find(g=>g.registrationId===id);
  if (!prior) throw new CliFailure('terminal_grant_missing',2);
  return request({operation:'terminal.revoke',payload:{registrationId:id,expectedRevision:prior.revision}});
}

export const terminalProblems: Record<string,string> = {
  personal_terminal_unsupported: '请升级本机 Fleet 后台服务。当前服务无法单独授权个人终端。',
  terminal_unsupported: '此系统或 Agent 暂不支持交互终端。',
  terminal_workspace_required: '有多个工作区，请用 --workspace <id> 指定，可重复使用。',
  terminal_revision_required: '个人授权已停用或范围有变化。请用 fleet terminal list 核对，再用 --revision 指定当前修订号。',
  terminal_grant_missing: '这个 Agent 尚未获得终端授权。',
  terminal_scope_conflict: '这个 Agent 已有其他授权，请核对终端和任务执行授权。',
  agent_recovery_terminal_required: '用 --apply --terminal 恢复交互终端。',
  agent_recovery_terminal_not_restorable: '没有可恢复的个人终端授权。请用 fleet terminal list 查看。',
  agent_recovery_entry_unavailable: '入口检查未通过，请核对本机 CLI 的安装路径。',
  agent_recovery_target_changed: '设备绑定已变化，请核对原工作台地址和设备。',
  agent_recovery_authorization_changed: '授权已变化，请重新核对恢复计划。',
  execution_root_changed: '工作区目录已变化，请核对原路径和工作区登记。',
  agent_not_registered: '这个 Agent 还没登记。请先运行 fleet agents register。',
  platform_pairing_required: '请先用 fleet setup 配对设备。',
  execution_authorization_changed: 'Agent、入口或设备绑定已变化，请核对本机登记。',
  execution_workspace_denied: '工作区未启用或不在这个 Agent 的登记范围内。',
  execution_revision_conflict: '授权已变化。运行 fleet terminal list 核对后再操作。',
  daemon_unavailable: '请确认后台服务正在运行，自定义节点请沿用 --data-dir。',
  interrupted: '已中断。运行 fleet terminal list 核对授权状态。',
};

function summary(g:Pick<Grant,'registrationId'|'workspaceIds'>) {
  return display(g.registrationId) + ' · ' + g.workspaceIds.map(display).join('、');
}
export function terminalRecoveryResult(data:unknown):string | undefined {
  const r = data as {registrationId:string;terminal?:{workspaceIds:string[]};nextAction?:string};
  if (!r.terminal) return;
  return summary({registrationId:r.registrationId,workspaceIds:r.terminal.workspaceIds}) + '\n' +
    (r.nextAction ?? '已复核本机入口，个人终端已授权。');
}
export function terminalResult(command:string,value:unknown) {
  if (command === 'terminal list') {
    const {grants,transport} = value as Status;
    if (!grants.length) return '没有独立的个人终端授权。';
    return grants.map(g=>{
      const sent = transport.sent.filter(s=>s.registrationId===g.registrationId);
      const state = !g.enabled ? '已停用' : !transport.connected ? '等待连接' :
        sent.some(s=>s.unavailable) ? '入口已变化，请在本机复核' :
        g.workspaceIds.every(id=>sent.some(s=>s.workspaceId===id)) ? '已发送到工作台' : '等待同步';
      return summary(g) + ' · ' + state + ' · 修订 ' + g.revision;
    }).join('\n');
  }
  const g = value as Grant;
  return g.enabled ? summary(g) + '\n终端已授权，可在工作台打开。\n' +
    display(g.target.origin) + '/nodes?view=devices'
    : summary(g) + '\n个人终端访问权限已撤销。';
}
