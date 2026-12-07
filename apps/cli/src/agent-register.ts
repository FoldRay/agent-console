import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { HostControlError, parseAgentRegistration } from '@agent-console/contracts';
import type { DaemonCommand } from '@agent-console/contracts';
import type { WorkspaceGrant } from '@agent-console/local-runtime';
import { CliFailure } from './errors.ts';
import { readSetupPlan } from './setup.ts';
import { display } from './setup-output.ts';
import { agentPathCheck, suggestAgent } from './setup-wizard.ts';
import type { WizardUI } from './setup-wizard.ts';

type Workspace = Pick<WorkspaceGrant, 'workspaceId' | 'repository'>;
type Read = (command: DaemonCommand & { operation: 'workspace.list' | 'workspace.get' }) => Promise<unknown>;
type UI = Pick<WizardUI, 'input' | 'choose' | 'many'>;

// Older daemons cannot enumerate workspaces. Use only live grants that match this node's saved plan.
async function candidates(directory: string, read: Read): Promise<Workspace[] | null> {
  try {
    return await read({ operation: 'workspace.list', payload: {} }) as Workspace[];
  } catch (error) {
    if (error instanceof HostControlError && error.message === 'control_limit') return null;
    if (!(error instanceof CliFailure && error.message === 'unsupported_operation')) throw error;
  }
  const file = join(directory, 'setup-plan.json');
  if (!existsSync(file)) return null;
  const available: Workspace[] = [];
  for (const item of readSetupPlan(file).workspaces) {
    let grant: WorkspaceGrant;
    try {
      grant = await read({ operation: 'workspace.get', payload: { workspaceId: item.workspaceId } }) as WorkspaceGrant;
    } catch (error) {
      if (error instanceof HostControlError && error.message === 'workspace_not_registered') continue;
      throw error;
    }
    if (!grant.enabled) continue;
    if (grant.workspaceId !== item.workspaceId || (grant.kind ?? 'git') !== (item.kind ?? 'git') || grant.repository !== item.repository) {
      throw new CliFailure('registration_workspace_changed', 2);
    }
    available.push(grant);
  }
  return available.length ? available : null;
}

async function chooseWorkspaces(directory: string, read: Read, ui?: UI): Promise<string[]> {
  const choices = await candidates(directory, read);
  if (!choices) {
    if (!ui) throw new CliFailure('registration_workspace_required', 2);
    return [await ui.input('已登记的工作区 ID')];
  }
  if (!choices.length) throw new CliFailure('registration_no_workspace', 2);
  if (choices.length === 1) return [choices[0]!.workspaceId];
  if (!ui) throw new CliFailure('registration_workspace_required', 2);
  return ui.many('选择工作区（空格选择，回车完成）', choices.map(w => ({
    name: display(w.workspaceId) + ' · ' + display(w.repository), value: w.workspaceId,
  })));
}

interface Options {
  'data-dir': string;
  id?: string | undefined;
  executable?: string | undefined;
  workspace?: string[] | undefined;
  arg?: string[] | undefined;
}

/** Resolve a normal agent.register payload. No probing, registration or grants here. */
export async function resolveRegistration(kind: string | undefined, flags: Options, read: Read, ui?: UI) {
  if (!kind) {
    if (!ui) throw new CliFailure('registration_kind_required', 2);
    kind = await ui.choose('登记哪个 Agent？', [
      { name: 'Codex CLI', value: 'codex' }, { name: 'Claude Code', value: 'claude-code' },
    ]);
  }
  const agentKind = kind === 'claude-code' ? 'claude' : kind;
  if (agentKind !== 'codex' && agentKind !== 'claude') throw new CliFailure('registration_kind_required', 2);
  let file = flags.executable ?? suggestAgent(agentKind);
  if (file === undefined) {
    if (!ui) throw new CliFailure('registration_entry_required', 2);
    file = await ui.input(`在 PATH 中找不到 ${agentKind}，请输入可执行文件的绝对路径`, undefined, agentPathCheck);
  }
  if (!isAbsolute(file)) throw new CliFailure('absolute_executable_required', 2);
  const workspaceIds = flags.workspace ?? await chooseWorkspaces(flags['data-dir'], read, ui);
  return parseAgentRegistration({
    registrationId: flags.id ?? agentKind, agentKind,
    nativeCommand: { file, args: flags.arg ?? [] }, workspaceIds,
  });
}
