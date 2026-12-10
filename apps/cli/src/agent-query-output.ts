import type { inspectClaudeEnvironment } from '@agent-console/local-runtime';
import { agentName, registrationStatus, type RegistrationEntry } from './register-output.ts';
import { display } from './setup-output.ts';
import { workspaceTerminalStatus, type TerminalStatus } from './terminal.ts';

export type AgentEnvironmentReport = Awaited<ReturnType<typeof inspectClaudeEnvironment>>;
export type RegisteredEnvironmentReport = AgentEnvironmentReport & { registrationId: string };
const platformNames: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };

export function agentListResult(page: {
  items: RegistrationEntry[];
  nextAfterRegistrationId: string | null;
  terminal: TerminalStatus | null;
  executionTerminals: Pick<RegistrationEntry, 'registrationId' | 'workspaceIds'>[];
  directory: string;
}): string {
  if (!page.items.length) return '本页没有 Agent 登记。在项目根目录运行 pnpm connect codex <工作目录> --access terminal 可接入个人终端。';
  const lines = ['本机 Agent'];
  for (const entry of page.items) {
    const fields = [display(entry.registrationId), agentName(entry.agentKind), registrationStatus(entry)];
    if (entry.probe.status !== 'entry_checked') fields.push('任务接口检查 ' + display(entry.probe.diagnostic ?? entry.probe.status));
    else if (entry.probe.version) fields.push('上次检查版本 ' + display(entry.probe.version));
    lines.push('  ' + fields.join(' · '));
    const execution = page.executionTerminals.find(g => g.registrationId === entry.registrationId);
    for (const workspace of entry.workspaceIds) {
      const state = entry.enabled && !entry.removal ? ' · 网页终端 · ' +
        workspaceTerminalStatus(page.terminal, entry.registrationId, workspace, page.directory, execution?.workspaceIds.includes(workspace)) : '';
      lines.push('    工作区 ' + display(workspace) + state);
    }
  }
  if (page.nextAfterRegistrationId) lines.push('查看下一页时追加 --after ' + display(page.nextAfterRegistrationId));
  return lines.join('\n');
}

export function agentDoctorResult(result: AgentEnvironmentReport | { items: RegisteredEnvironmentReport[] }): string {
  const reports: (AgentEnvironmentReport & { registrationId?: string })[] = 'items' in result ? result.items : [result];
  if (!reports.length) return '本机没有可诊断的 Agent 登记。';
  const lines = ['沙箱依赖检查（适用于 Linux 上的 Claude Code）'];
  for (const report of reports) {
    const platform = platformNames[report.platform] ?? display(report.platform);
    const status = { not_applicable: '无需此项检查', prerequisites_available: '依赖已就绪', action_required: '需要处理' }[report.status];
    const id = report.registrationId ? display(report.registrationId) + ' · ' : '';
    lines.push(`  ${id}${agentName(report.agentKind)} · ${platform} · ${status}`);
    for (const check of report.checks) {
      lines.push(`    ${display(check.id)}  ${check.status === 'pass' ? '通过' : '失败'}` + (check.nextAction ? ' · ' + display(check.nextAction) : ''));
    }
  }
  return lines.join('\n');
}
