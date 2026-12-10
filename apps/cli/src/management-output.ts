import { consoleScope } from '@agent-console/contracts';
import type { diagnoseLocal } from '@agent-console/local-runtime/doctor';
import type { DaemonStore } from '@agent-console/local-runtime';
import type { ServiceManager } from '@agent-console/local-runtime/service-manager';
import type { clientRuntime } from './runtime.ts';
import { display } from './setup-output.ts';

const fields: Record<string, string> = {
  workspaceId: '工作区 ID', workspaceIds: '工作区', repository: '路径', kind: '类型', enabled: '已启用',
  registrationId: 'Agent 登记 ID', agentKind: 'Agent 类型', revision: '修订号', agentRevision: 'Agent 修订号',
  probe: '上次入口检查', diagnostic: '诊断', checkedAt: '检查时间', version: '版本', adapterVersion: '适配器版本',
  compatibility: '兼容性', sandboxCheck: '沙箱检查', runtimeRead: '运行时读取权限', count: '数量',
  installation: '安装状态', serviceId: '服务 ID', startupMode: '启动方式', desired: '期望状态', daemon: '后台服务',
  backend: '系统服务', recovery: '恢复服务', operation: '服务操作', requestId: '请求 ID', accepted: '已受理',
  completed: '已完成', registered: '已注册', reachable: '可连接', process: '进程', platformConnection: '平台连接',
  taskId: '任务 ID', attemptId: '执行 ID', commandId: '命令 ID', status: '状态', state: '状态',
  reason: '原因', phase: '阶段', workspacePhase: '工作区阶段', stateSource: '状态来源', observedAt: '观察时间',
  start: '启动回执', host: '执行进程', task: '任务', cancellation: '取消请求', scope: '范围',
  items: '记录', events: '事件', seq: '序号', nextSeq: '当前游标', lastSeq: '最近序号', cursor: '游标',
  attempts: '尝试次数', query: '查询命令', nextAction: '下一步', snapshot: '最近快照', device: '设备',
  deviceId: '设备 ID', ownerName: '所有者', name: '名称',
  origin: '工作台地址', pairing: '配对', approval: '审批', code: '代码', expiresAt: '到期时间',
  grants: '授权', target: '目标', toolProfile: '工具权限', interactiveTerminal: '允许交互终端',
  sourceId: '来源 ID', directory: '目录', publication: '发布状态', connected: '已连接', updatedAt: '更新时间',
  observationIsHistorical: '历史观察', dataPreserved: '数据已保留', restartRequired: '需要重启',
};
const states: Record<string, string> = {
  not_installed: '未安装', installed: '已安装', uninstalled: '已卸载', installing: '安装中', upgrading: '升级中',
  uninstalling: '卸载中', running: '运行中', stopped: '已停止', starting: '启动中', draining: '正在收尾',
  blocked: '受阻', unknown: '未知', not_checked: '未检查', pending: '待处理', succeeded: '已完成',
  failed: '失败', waiting: '等待中', retry_wait: '等待重试', in_flight: '执行中', needs_attention: '需要处理',
  superseded: '已被后续操作取代', entry_checked: '入口已检查', unavailable: '不可用', current: '有效',
  exit_recorded: '已记录进程退出', local_daemon: '本机后台服务', local_service_state: '本机服务记录',
  paired: '已配对', unpaired: '尚未配对', awaiting_confirmation: '等待配对确认',
};
const enumFields = new Set(['status', 'state', 'phase', 'installation', 'desired', 'process', 'platformConnection', 'stateSource']);
function scalar(value: unknown, key: string): string {
  if (value == null) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  const text = String(value);
  return enumFields.has(key) && Object.hasOwn(states, text) ? states[text]! : display(text);
}

// Keep extra fields from newer daemons visible. Only translate known field names and enum values.
export function detailLines(value: unknown, indent = ''): string[] {
  if (value === null || typeof value !== 'object') return [indent + scalar(value, '')];
  if (Array.isArray(value)) {
    if (!value.length) return [indent + '暂无记录'];
    return value.flatMap(item => {
      const [first = '无字段', ...rest] = detailLines(item);
      return [indent + '• ' + first, ...rest.map(line => indent + '  ' + line)];
    });
  }
  const localScope = 'teamId' in value && value.teamId === consoleScope.teamId &&
    'ownerSubject' in value && value.ownerSubject === consoleScope.ownerSubject;
  return Object.entries(value).flatMap(([key, item]) => {
    if (localScope && (key === 'teamId' || key === 'ownerSubject')) return [];
    const label = indent + (Object.hasOwn(fields, key) ? fields[key] : display(key));
    if (Array.isArray(item) && item.every(v => v === null || typeof v !== 'object')) {
      return [label + '  ' + (item.length ? item.map(v => scalar(v, key)).join('、') : '无')];
    }
    if (item === null || typeof item !== 'object') return [label + '  ' + scalar(item, key)];
    return [label, ...detailLines(item, indent + '  ')];
  });
}

type Report = Awaited<ReturnType<typeof diagnoseLocal>>;
const checkNames: Record<string, string> = {
  'data.access': '节点目录读写', 'data.compatibility': '数据版本', 'runtime.node': 'Node 版本', 'runtime.os': '操作系统',
  'service.database': '服务安装记录', 'service.installation': '服务安装', 'service.directory': '服务数据目录',
  'service.platform': '服务运行平台', 'service.entry': '服务启动入口', 'service.native': '系统服务',
  'service.recovery_native': '系统恢复服务', 'service.consistency': '服务记录一致性', 'daemon.ipc': '后台服务连接',
  'agents.entries': 'Agent 入口', 'platform.observation': '会话上报', 'platform.execution': '执行通道',
  'execution.catalog': '执行资源上报', 'execution.capacity': '执行容量',
};
const checkActions: Record<string, string> = {
  directory_access_unavailable: '核对 --data-dir 指向的目录，以及当前用户的读写权限。',
  unsupported_node_major: '请使用 Node 24 运行 Agent Console。',
  daemon_ipc_unavailable: '请启动节点，用 pnpm fleet daemon status 查看连接状态。自定义节点目录请沿用 --data-dir。',
  no_enabled_agents: '在项目根目录运行 pnpm connect codex <工作目录> --access terminal 接入 Agent。',
  agent_query_failed: '后台服务可连接后，运行 pnpm fleet agents list。',
};
export function doctorResult(report: Report): string {
  const issues = report.checks.filter(check => check.status === 'fail' || check.status === 'warn');
  const skipped = report.checks.filter(check => check.status === 'skipped').length;
  const passed = report.checks.length - issues.length - skipped;
  const lines = ['本机诊断 · ' + (report.healthy ? '必需检查通过' : '需要处理')];
  for (const check of issues) {
    const name = checkNames[check.id] ?? display(check.id);
    lines.push('  ' + (check.status === 'fail' ? '失败' : '提醒') + ' · ' + name + ' [' + display(check.code) + ']');
    const action = checkActions[check.code] ?? check.nextAction;
    if (action) lines.push('    ' + display(action));
  }
  lines.push('通过 ' + passed + ' 项，需关注 ' + issues.length + ' 项，跳过 ' + skipped + ' 项');
  return lines.join('\n');
}

export function runtimeResult(runtime: ReturnType<typeof clientRuntime>): string {
  const distribution = runtime.distribution === 'workspace_development' ? '开发工作区' : display(runtime.distribution);
  const platform = runtime.platform === 'darwin' ? 'macOS' : runtime.platform === 'win32' ? 'Windows' : runtime.platform;
  return ['Agent Console ' + display(runtime.version) + ' · ' + distribution + ' · ' + platform + ' ' + display(runtime.arch),
    'Node ' + runtime.nodeMajor + '  ' + display(runtime.node), '后台服务入口  ' + display(runtime.daemonEntry)].join('\n');
}

export function workspaceListResult(page: { items: {workspaceId: string; repository: string}[] }): string {
  if (!page.items.length) return '没有已启用的工作区。使用 pnpm connect 接入 Agent 时会同时登记工作目录。';
  return ['可用工作区', ...page.items.map(w => '  ' + display(w.workspaceId) + '  ' + display(w.repository))].join('\n');
}

export function daemonStatusResult(result: Awaited<ReturnType<ServiceManager['status']>>): string {
  const {daemon} = result;
  const connection = daemon.reachable ? (daemon.snapshot?.phase ? scalar(daemon.snapshot.phase, 'phase') : '可连接') : '未连接';
  const lines = ['本机节点 · ' + connection,
    '系统服务  ' + scalar(result.installation, 'installation')];
  if (!('serviceId' in result)) {
    if (!daemon.reachable) lines.push('在本机运行 pnpm start，或在其他执行设备上运行 pnpm device。');
    return lines.join('\n');
  }
  const backend = result.backend as {process: string};
  lines.push('期望状态  ' + scalar(result.desired, 'desired'), '系统进程  ' + scalar(backend.process, 'process'));
  if (result.operation) lines.push('服务操作  ' + scalar(result.operation.status, 'status') + ' · ' + display(result.operation.requestId));
  lines.push('观察时间  ' + display(result.observedAt));
  return lines.join('\n');
}

export function taskListResult(page: ReturnType<DaemonStore['taskPage']>): string {
  if (!page.items.length) return '本页没有符合条件的本机任务。';
  const lines = ['本机任务'];
  for (const task of page.items) {
    const state = task.host?.status ?? task.start?.status ?? task.workspacePhase;
    const fields = [display(task.taskId), '工作区 ' + display(task.workspaceId), scalar(state, 'status')];
    if (task.registrationId) fields.push(display(task.registrationId));
    if (task.start) fields.push('执行 ' + display(task.start.attemptId));
    if (task.cancellation) fields.push('已请求取消');
    lines.push('  ' + fields.join(' · '));
  }
  if (page.nextAfterTaskId) lines.push('查看下一页时追加 --after ' + display(page.nextAfterTaskId));
  lines.push('任务的最终结果请在工作台查看。');
  return lines.join('\n');
}
