import { run } from '@oclif/core';
import { fileURLToPath } from 'node:url';
import { COMMANDS, localWarnings } from './commands.ts';
import { CliFailure, cliError } from './errors.ts';
import {clientVersion} from './runtime.ts';
import {argumentHelp, helpTopic, humanHelp, machineHelp} from './help.ts';
import { display, setupError, setupResult } from './setup-output.ts';
import { registrationProblems, registrationResult } from './register-output.ts';
import { agentDoctorResult, agentListResult } from './agent-query-output.ts';
import { terminalProblems, terminalRecoveryResult, terminalResult } from './terminal.ts';
import { daemonStatusResult, detailLines, doctorResult, runtimeResult, taskListResult, workspaceListResult } from './management-output.ts';

const root = fileURLToPath(new URL('../package.json', import.meta.url));
const safeJSON = (value: unknown, pretty = false) => JSON.stringify(value, null, pretty ? 2 : undefined)
  .replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
type Outcome = {schemaVersion: 1; warnings?: string[]} & (
  | {command: string; ok: true; data: unknown}
  | {command: string; ok: false; error: ReturnType<typeof cliError>['error']});

function human(r: Outcome): string {
  if (!r.ok) {
    const {code, message, details} = r.error;
    if (code === 'unknown_command') return '找不到这个命令。运行 pnpm fleet --help 查看可用命令。';
    if (r.command === 'doctor' && code === 'doctor_checks_failed') return doctorResult(details as Parameters<typeof doctorResult>[0]);
    if ((r.command === 'agents doctor' || r.command === 'agents verify-sandbox') && code === 'agent_environment_action_required') {
      return '环境诊断 [' + code + ']\n' + agentDoctorResult(details as Parameters<typeof agentDoctorResult>[0]);
    }
    if (r.command === 'setup' && code !== 'invalid_arguments') return setupError(r.error);
    const title = r.command.startsWith('terminal ') ? '终端操作未完成' : r.command === 'agents register' ? '登记未完成' : '命令未完成';
    return [title + ' [' + display(code) + ']', message, ...(details === undefined ? [] : detailLines(details))].join('\n');
  }
  switch (r.command) {
    case 'setup': return setupResult(r.data as Parameters<typeof setupResult>[0]);
    case 'doctor': return doctorResult(r.data as Parameters<typeof doctorResult>[0]);
    case 'runtime': return runtimeResult(r.data as Parameters<typeof runtimeResult>[0]);
    case 'daemon status': return daemonStatusResult(r.data as Parameters<typeof daemonStatusResult>[0]);
    case 'workspaces list': return workspaceListResult(r.data as Parameters<typeof workspaceListResult>[0]);
    case 'tasks list': return taskListResult(r.data as Parameters<typeof taskListResult>[0]);
    case 'agents register': return registrationResult(r.data as Parameters<typeof registrationResult>[0]);
    case 'agents list': return agentListResult(r.data as Parameters<typeof agentListResult>[0]);
    case 'agents doctor': return agentDoctorResult(r.data as Parameters<typeof agentDoctorResult>[0]);
    case 'observe hook-config': return safeJSON(r.data, true);
    case 'agents recover': {
      const personal = terminalRecoveryResult(r.data);
      if (personal) return personal;
      break;
    }
  }
  if (r.command.startsWith('terminal ')) return terminalResult(r.command, r.data);
  const id = r.command.replaceAll(' ', ':') as keyof typeof COMMANDS;
  const lines = [COMMANDS[id].summary, ...detailLines(r.data)];
  if (r.command.startsWith('tasks ') || r.command === 'logs' || r.command === 'starts inspect') {
    lines.push('以上为本机执行记录。任务的最终结果请在工作台查看。');
  }
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const separator = argv.indexOf('--');
  const flags = separator === -1 ? argv : argv.slice(0, separator);
  const json = flags.includes('--json');
  const start = flags.findIndex(token => token !== '--json' && token !== '--no-interactive');
  // Command names come only from our catalogue, never from arbitrary argument values.
  const key = (Object.keys(COMMANDS) as (keyof typeof COMMANDS)[]).find(id => {
    return start >= 0 && id.split(':').every((part, i) => flags[start + i] === part);
  });
  const topic = helpTopic(argv, flags);
  const version = flags.includes('--version');
  const command = (topic || key)?.replaceAll(':', ' ') ?? 'fleet';
  let emitted = false;
  const write = (text: string, failed = false) => {
    if (emitted) return; emitted = true;
    (json || !failed ? process.stdout : process.stderr).write(text + '\n');
  };
  const emit = (value: Outcome) => write(json ? safeJSON(value) : human(value), !value.ok);
  const fail = (error: unknown) => {
    const outcome = cliError(error, key);
    if (key === 'agents:register') outcome.error.message = registrationProblems[outcome.error.code] ?? outcome.error.message;
    if ((key === 'agents:list' || key === 'agents:doctor') && outcome.error.code === 'daemon_unavailable') {
      outcome.error.message = registrationProblems.daemon_unavailable!;
    }
    if (key?.startsWith('terminal:') || key === 'agents:recover' || outcome.error.code === 'terminal_scope_conflict') {
      outcome.error.message = terminalProblems[outcome.error.code] ?? outcome.error.message;
    }
    if (key && outcome.error.code === 'invalid_arguments') {
      outcome.error.message = argumentHelp(key, flags);
    }
    if (key === 'observe:hook-config' && outcome.error.code === 'observation_not_enabled') {
      outcome.error.message += '生成钩子配置需要启用 --codex-hooks。';
    }
    if (key === 'workspaces:list' && outcome.error.code === 'unsupported_operation') {
      outcome.error.message = '该后台服务不支持列出工作区。已知 ID 可用 pnpm fleet workspaces inspect <id> --data-dir <dir> 查询。';
    }
    if (key === 'workspaces:list' && outcome.error.code === 'control_limit') {
      outcome.error.message = '可用工作区超出后台服务的列表上限。已知 ID 可用 pnpm fleet workspaces inspect <id> --data-dir <dir> 查询。';
    }
    process.exitCode = outcome.exitCode;
    emit({ schemaVersion: 1, ok: false, command, error: outcome.error });
  };
  const interrupted = () => {
    fail(new CliFailure('interrupted', 130));
    // Exiting closes only this observer's socket. It sends no daemon/Agent signal.
    process.exit(130);
  };
  process.once('SIGINT', interrupted);
  try {
    const scope = topic || key;
    const warnings = scope === 'setup' || scope?.startsWith('platform:') || scope?.startsWith('observe:') ? [] : localWarnings;
    if (topic === null) throw new CliFailure('unknown_command', 2);
    if (version) {
      if (!key && topic === undefined) throw new CliFailure('unknown_command', 2);
      if (json) emit({schemaVersion: 1, ok: true, command, data: clientVersion, warnings});
      else write('fleet ' + clientVersion.version);
    } else if (topic !== undefined) {
      if (json) emit({schemaVersion: 1, ok: true, command, data: machineHelp(topic), warnings});
      else write(humanHelp(topic));
    } else {
      if (!key) throw new CliFailure('unknown_command', 2);
      // Place mode flags after the command and before its arguments. A missing option value must not consume them.
      const names = key.split(':');
      const commandArgs = start === 0 ? argv : [...names, ...argv.slice(0, start), ...argv.slice(start + names.length)];
      const data = await run(commandArgs, root);
      emit({ schemaVersion: 1, ok: true, command, data, warnings });
    }
  } catch (error) { fail(error); }
  finally { process.removeListener('SIGINT', interrupted); }
}
