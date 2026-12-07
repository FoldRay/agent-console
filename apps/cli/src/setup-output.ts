import type { setupNode } from './setup.ts';

type Result = Awaited<ReturnType<typeof setupNode>>;

/** Keep untrusted values on a single line while preserving readable device names and paths. */
export function display(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function webApprovalText(result: Result): string {
  const code = result.pairing?.code;
  return '请在设备页确认配对\n' + display(result.webUrl) +
    (code ? '\n配对码  ' + display(code) : '\n运行 fleet platform status 查看配对码。');
}

export function setupResult(result: Result): string {
  const resume = '运行原来的 fleet setup 命令继续。';
  if (result.state === 'awaiting_web_approval') return webApprovalText(result) + '\n确认后，' + resume;
  const agents = result.agents;
  const published = agents.filter(a => a.execution);
  const status = result.ready ? `平台已确认 ${published.length} 个 Agent，可接收文件任务。`
    : result.state === 'awaiting_publication' ? '正在等待平台确认 Agent，暂不能接收任务。' + resume
    : agents.length ? `已登记 ${agents.length} 个 Agent，本计划未授权执行。查看授权用法请运行 fleet execution authorize --help。`
    : '本计划未登记 Agent，暂不能接收任务。运行 fleet agents register 选择 Agent。自定义节点目录请沿用 --data-dir。';
  return `设备已配对\n${status}\n设备页  ${display(result.webUrl)}`;
}

const workspaceProblems: Record<string, string> = {
  invalid_repository: '工作区目录不存在或不可访问。请检查路径和读取权限。',
  repository_root_required: '计划要求 Git 仓库根目录，当前路径下没有可用的 Git 仓库。',
  directory_workspace_contains_git: '目录中已有 .git，不能按普通目录登记。',
  git_operation_failed: 'Git 检查失败。请确认后台服务能运行 Git，并能读取仓库根目录。',
  workspace_registration_conflict: '这个工作区 ID 已绑定其他来源。用 fleet workspaces inspect 核对原登记。',
  workspace_root_overlap: '工作区和已有目录重叠。请核对已登记的工作区与服务数据目录。',
  setup_workspace_disabled: '工作区已停用。向导不会自动重新启用。',
};

const setupProblems: Record<string, string> = {
  setup_config_required: '请在交互终端运行向导。脚本或 --json 模式需要 --config <计划文件>。',
  invalid_setup_config: '无法读取有效的接入计划。请检查文件路径和配置内容。',
  setup_plan_write_failed: '未能保存计划。请检查数据目录的写入权限和已有计划。',
  setup_config_changed: '计划和首次接入时不同。请用原计划续跑，或单独管理工作区和 Agent。',
  invalid_arguments: '请检查命令选项。运行 fleet setup --help 查看用法。',
  invalid_setup_options: '请检查超时时间。',
  setup_busy: '同一设备已有接入流程在运行。请等它结束。',
  setup_service_stopped: '后台服务已被手动停止。请先启动服务再继续。',
  setup_service_changed: '后台服务和原计划不一致。请核对安装版本和路径。',
  setup_daemon_not_running: '后台服务没有运行。请用 fleet daemon status 检查服务状态。',
  setup_platform_changed: '平台地址或设备名称与本机原绑定不一致。',
  setup_device_changed: '当前设备与原绑定不同。请用 fleet platform status 核对配对状态。',
  platform_pairing_expired: '配对码已过期。用 fleet platform forget 清除本次配对，再运行原来的接入命令。',
  setup_identity_mismatch: '这台设备未绑定当前工作台。',
  setup_agent_unavailable: 'Agent 已停用或入口检查失败。请用 fleet agents inspect 检查登记信息。',
  setup_authorization_changed: '执行权限已变化。向导不会恢复已撤销的授权。',
  interrupted: '已退出向导。已保存的进度会保留。',
};

export function setupError(error: { code: string; details?: unknown }): string {
  const { code } = error;
  const details = error.details as { workspaceId?: string; paired?: boolean; registrationId?: string } | undefined;
  const step = details?.workspaceId ? `工作区 ${display(details.workspaceId)}${details.paired ? ' 登记未完成' : ' 检查未通过'}`
    : details?.registrationId ? 'Agent ' + display(details.registrationId) : '接入未完成';
  const lines = [`${details?.paired ? '设备已配对。' : ''}${step} [${display(code)}]`];
  lines.push(workspaceProblems[code] ?? setupProblems[code] ?? '请用 fleet doctor 检查本机服务和连接状态。');
  if (details?.paired) lines.push('处理后运行原来的 fleet setup 命令继续，无需重新配对。');
  else if (code === 'repository_root_required') lines.push('请改用仓库根目录。普通目录可在计划中将 kind 设为 directory。');
  else if (code === 'directory_workspace_contains_git') lines.push('请确认路径，在计划中将 kind 设为 git。');
  return lines.join('\n');
}
