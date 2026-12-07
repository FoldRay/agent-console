import type { ExecutionResource, PlatformState, Task } from './types';
export function executionAvailability(state: PlatformState, id: string): { state: 'ready' | 'waiting' | 'unavailable'; description: string } {
  const resource = state.executionResources?.find(r => r.id === id);
  if (resource) {
    if (!resource.published) return { state: 'unavailable', description: '此 Agent 的执行授权已撤回，请选择已发布的资源。' };
    if (!resource.online) return { state: 'waiting', description: '此 Agent 离线，任务需要等待原设备重新连接。' };
    if (resource.occupied || (resource.lifecycle?.active ?? 0) > 0) return { state: 'waiting', description: '此设备正在执行任务，新任务将排队等待。' };
    if (resource.ready) return { state: 'ready', description: '此 Agent 在线，可接收任务。' };
    return { state: 'waiting', description: resource.lifecycle?.phase === 'blocked' ? '此设备需要处理本机异常，恢复后才能执行任务。' : resource.lifecycle?.phase === 'draining' ? '此设备正在停止接收新任务，恢复接单后才能执行。' : '此设备正在核对执行状态，完成后才能接收任务。' };
  }
  const agent = state.inventory?.agents.find(a => a.id === id);
  if (!agent) return { state: 'unavailable', description: '此 Agent 已不可用，请重新选择执行资源。' };
  if (!agent.enabled || !state.inventory?.workspace.enabled) return { state: 'unavailable', description: '此演示 Agent 或工作区已停用，请在本机启用或选择其他资源。' };
  if (!(state.legacyOnline ?? state.online)) return { state: 'waiting', description: '演示节点离线，任务需要等待重新连接。' };
  if (state.inventory.lifecycle?.active) return { state: 'waiting', description: '演示节点正在执行任务，新任务将排队等待。' };
  if (state.inventory.lifecycle?.phase !== 'running') return { state: 'waiting', description: '演示节点尚未恢复接单，请检查后台服务状态。' };
  return { state: 'ready', description: '演示节点在线，仅支持声明的文件输出。' };
}

export function executionSummary(state: PlatformState, ids?: string[]) {
  const resources = (state.executionResources ?? []).filter(r => r.published && (!ids || ids.includes(r.id)));
  const development = resources.filter(r => r.toolProfile === 'workspace_development_v1');
  return { published: resources.length, online: resources.filter(r => r.online).length, development: development.length, developmentOnline: development.filter(r => r.online).length };
}
export function executionMode(profile: unknown = undefined) {
  if (profile === undefined || profile === 'fixed_files_v1') return {label:'固定文件',description:'仅可写入声明的输出文件，不开放通用命令执行。'};
  if (profile === 'workspace_development_v1') return {label:'代码开发',description:'可在本机授权的工作树内修改代码、执行测试和构建；超出权限的操作仍需审批。'};
  return {label:'未知模式',description:'当前工作台无法识别此执行模式，请检查节点版本。'};
}
export function selectedExecutionMode(state: PlatformState, id: string) {
  const resource=state.executionResources?.find(r=>r.id===id);
  if(resource)return executionMode(resource.toolProfile);
  return state.inventory?.agents.some(a=>a.id===id)?executionMode():null;
}
export function taskExecutionMode(task: Pick<Task,'command'|'executionTarget'>) {
  // An old Attempt's immutable command wins over a later resource or target update.
  if(task.command)return executionMode(task.command.execution.toolProfile);
  return task.executionTarget?executionMode(task.executionTarget.toolProfile):null;
}
export function executionState(resource: ExecutionResource) {
  if (!resource.published) return '已撤回';
  if (!resource.online) return '离线';
  if (resource.occupied || (resource.lifecycle?.active ?? 0) > 0) return '执行中';
  if (resource.ready) return '可接单';
  return resource.lifecycle?.phase === 'draining' ? '正在排空' : resource.lifecycle?.phase === 'blocked' ? '需要处理' : '等待对账';
}
export function executionAgents(state: PlatformState, statusCurrent = true) {
  return [
    ...(state.executionResources ?? []).filter(r=>r.published).map(r=>({id:r.id,label:`${r.deviceName} · ${r.registrationId} · ${r.workspaceId} · ${executionMode(r.toolProfile).label}${statusCurrent ? `（${executionState(r)}）` : ''}`})),
    ...(state.inventory?.agents ?? []).map(a=>({id:a.id,label:`${a.id} · 本机演示节点 · 固定文件`}))
  ];
}
export function executionLabel(state: PlatformState, id: string, statusCurrent = true) {
  const selected=executionAgents(state,statusCurrent).find(a=>a.id===id);
  if(selected)return selected.label;
  const historical=state.executionResources?.find(r=>r.id===id);
  return historical ? `${historical.deviceName} · ${historical.registrationId} · ${historical.workspaceId} · ${executionMode(historical.toolProfile).label}（已撤回）` : id.startsWith('fleet-device-') ? `${id}（资源不可用）` : id;
}
