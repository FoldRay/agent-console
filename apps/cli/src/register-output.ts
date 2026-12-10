import {display} from './setup-output.ts';

export const registrationProblems: Record<string, string> = {
  registration_kind_required: '请指定 Agent，例如 pnpm fleet agents register codex 或 pnpm fleet agents register claude。',
  registration_entry_required: '在 PATH 中找不到 Agent。请安装对应 CLI，或用 --executable 指定绝对路径。',
  registration_no_workspace: '没有可用的工作区。请先用 pnpm fleet workspaces register 登记工作区。',
  registration_workspace_required: '请用 pnpm fleet workspaces list 查看可用工作区，再用 --workspace <id> 指定，可重复使用。',
  registration_workspace_changed: '工作区与接入计划不一致。请核对路径后用 --workspace <id> 指定。',
  workspace_not_registered: '本机没有登记这个工作区。请核对 --workspace 和 --data-dir。',
  workspace_disabled: '工作区已停用。请指定其他工作区。',
  absolute_executable_required: '--executable 需要绝对路径。省略时会从 PATH 查找。',
  registration_conflict: '这个 ID 已有不同配置。原登记保留。如需另建一个，请用 --id 指定新 ID。',
  agent_removed: '这个 ID 已注销。请用 --id 指定新 ID。',
  daemon_unavailable: '未连接到后台服务。请确认服务正在运行。使用自定义节点目录时，请沿用接入时的 --data-dir。',
  invalid_arguments: '请检查命令选项。运行 pnpm fleet agents register --help 查看用法。',
  invalid_registration_input: '请核对登记 ID、入口和工作区 ID。',
  interrupted: '已中断。可用 pnpm fleet agents inspect 核对登记状态。',
};

export interface RegistrationEntry {
  registrationId: string;
  agentKind: string;
  workspaceIds: string[];
  enabled: boolean;
  revision?: number;
  removal?: {completedAt: string | null};
  probe: {status: string; version: string | null; diagnostic: string | null};
}
export function agentName(kind: string): string {
  if (kind === 'claude' || kind === 'claude-code') return 'Claude Code';
  return kind === 'codex' ? 'Codex CLI' : display(kind);
}
export function registrationStatus(entry: RegistrationEntry): string {
  if (entry.removal) return entry.removal.completedAt ? '已注销' : '正在注销';
  return entry.enabled ? '本机已登记' : '已停用';
}
export function registrationResult(entry: RegistrationEntry): string {
  const lines = [`${agentName(entry.agentKind)} · ${registrationStatus(entry)} · ${display(entry.registrationId)}`,
    '工作区  ' + entry.workspaceIds.map(display).join('、')];
  if (entry.revision !== undefined) lines.push('登记修订号  ' + entry.revision);
  if (entry.removal || !entry.enabled) lines.push('原登记状态未变。');
  else {
    if (entry.probe.status !== 'entry_checked') lines.push(`任务接口检查未通过 [${display(entry.probe.diagnostic ?? 'unavailable')}]。`);
    else lines.push('任务接口检查通过' + (entry.probe.version ? ' · ' + display(entry.probe.version) : ''));
    lines.push('要在工作台打开这个 Agent 的终端，在本机运行',
      '  pnpm fleet terminal authorize ' + display(entry.registrationId),
      '自定义节点请沿用 --data-dir。');
  }
  return lines.join('\n');
}
