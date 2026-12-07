import { run } from '@oclif/core';
import { fileURLToPath } from 'node:url';
import { COMMANDS, localWarnings } from './commands.ts';
import { CliFailure, cliError } from './errors.ts';
import {clientVersion} from './runtime.ts';
import {helpTopic, humanHelp, machineHelp} from './help.ts';
import { setupError, setupResult } from './setup-output.ts';
import { registrationProblems, registrationResult } from './register-output.ts';
import { terminalProblems, terminalRecoveryResult, terminalResult } from './terminal.ts';

const root = fileURLToPath(new URL('../package.json', import.meta.url));
const safeJSON = (value: unknown, pretty = false) => JSON.stringify(value, null, pretty ? 2 : undefined)
  .replace(/[\u007f-\u009f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
function readable(value: unknown, depth = 0): string {
  const indent = '  '.repeat(depth);
  if (value === null || typeof value !== 'object') return safeJSON(value);
  const entries = Array.isArray(value) ? value.map((item, index) => [String(index + 1), item] as const) : Object.entries(value);
  if (!entries.length) return Array.isArray(value) ? '[]' : '{}';
  return entries.map(([key, item]) => `${indent}${safeJSON(key)}:` + (item !== null && typeof item === 'object' && Object.keys(item).length
    ? `\n${readable(item, depth + 1)}` : ` ${safeJSON(item)}`)).join('\n');
}
function human(value: unknown): string {
  const r = value as { command: string; ok: boolean; data?: unknown; error?: { code: string; message: string; details?: unknown }; warnings?: string[] };
  if (!r.ok && r.error?.code === 'unknown_command') return '找不到这个命令。运行 fleet --help 查看可用命令。';
  if (r.command === 'setup') return r.ok ? setupResult(r.data as Parameters<typeof setupResult>[0]) : setupError(r.error!);
  if (r.command === 'agents recover' && r.ok) {
    const personal = terminalRecoveryResult(r.data);
    if (personal) return personal;
  }
  if (r.command.startsWith('terminal ')) return r.ok ? terminalResult(r.command,r.data) : `终端操作未完成 [${r.error!.code}]\n${r.error!.message}`;
  if (r.command === 'agents register') return r.ok ? registrationResult(r.data as Parameters<typeof registrationResult>[0])
    : `登记未完成 [${r.error!.code}]\n${r.error!.message}`;
  if (!r.ok) return `Error [${r.error!.code}]: ${r.error!.message}` + (r.error!.code === 'agent_environment_action_required' ? `\n${readable(r.error!.details)}` : '');
  return `${r.command}\n${readable(r.data)}\n${(r.warnings ?? []).map(w => `Note: ${w}`).join('\n')}`;
}
export async function main(argv = process.argv.slice(2)): Promise<void> {
  const flags = argv.slice(0, argv.indexOf('--') < 0 ? argv.length : argv.indexOf('--'));
  const json = flags.includes('--json');
  // Command names come only from our catalogue, never from arbitrary argument values.
  const key = Object.keys(COMMANDS).find(id => {
    const parts = id.split(':'); return parts.every((part, i) => argv[i] === part);
  });
  const topic = helpTopic(argv, flags);
  const version = flags.includes('--version');
  const command = (topic || key)?.replaceAll(':', ' ') ?? 'fleet';
  let emitted = false;
  const write = (text: string, failed = false) => {
    if (emitted) return; emitted = true;
    (json || !failed ? process.stdout : process.stderr).write(text + '\n');
  };
  const emit = (value: unknown, failed = false) => write(json ? safeJSON(value) : human(value), failed);
  const fail = (error: unknown) => {
    const outcome = cliError(error);
    if (key === 'agents:register') outcome.error.message = registrationProblems[outcome.error.code] ?? outcome.error.message;
    if (key?.startsWith('terminal:') || key === 'agents:recover' || outcome.error.code === 'terminal_scope_conflict') {
      outcome.error.message = terminalProblems[outcome.error.code] ?? outcome.error.message;
      if (key !== 'terminal:list') outcome.error.retryable = false;
    }
    if (key && (key === 'setup' || /:(register|unregister|disable|enable|refresh|install|uninstall|upgrade|start|stop|cancel)$/.test(key))) outcome.error.retryable = false;
    process.exitCode = outcome.exitCode;
    emit({ schemaVersion: 1, ok: false, command, error: outcome.error }, true);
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
      const data = await run(argv, root);
      emit({ schemaVersion: 1, ok: true, command, data, warnings });
    }
  } catch (error) { fail(error); }
  finally { process.removeListener('SIGINT', interrupted); }
}
