import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { HostJournal, connectHostControl, readHostDescriptor } from '@agent-console/local-runtime';
import type { HostScope } from '@agent-console/contracts';
import { parseHostLaunch } from './execution-host.ts';

function resolveHostEntry(): string {
  const tsPath = fileURLToPath(new URL('./execution-host.ts', import.meta.url));
  if (existsSync(tsPath)) return tsPath;
  const jsPath = fileURLToPath(new URL('./execution-host.js', import.meta.url));
  return existsSync(jsPath) ? jsPath : tsPath;
}
function childExecArgs(): string[] {
  return process.execArgv.filter(arg => !arg.startsWith('--inspect') && !arg.startsWith('--prof') && !arg.startsWith('--cpu-prof') && !arg.startsWith('--heap-prof'));
}

/** Launch once from a trusted local configuration. PID is not a readiness or ownership proof. */
export function launchDetachedHost(configPath: string): Promise<{ pid: number }> {
  return launchDetachedSnapshot(JSON.parse(readFileSync(configPath, 'utf8')));
}
/** Pass one validated snapshot via stdin; never reread a mutable launch file in the child. */
export function launchDetachedSnapshot(value: unknown): Promise<{ pid: number }> {
  const config = parseHostLaunch(value);
  if (config.controlTransport !== 'ipc') throw new Error('ipc_required_for_detached_host');
  const payload = JSON.stringify(config);
  if (Buffer.byteLength(payload) > 1024 * 1024) throw new Error('launch_config_limit');
  const child = spawn(process.execPath, [...childExecArgs(), resolveHostEntry(), '--launch-stdin'],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  child.stdin.on('error', () => {});
  return new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('host_launch_failed')));
    child.once('spawn', () => { child.stdin.end(payload); child.unref(); resolve({ pid: child.pid! }); });
  });
}
export async function reconnectHost(directory: string, scope: HostScope) {
  return await connectHostControl(readHostDescriptor(directory, scope), scope);
}
/** A missing live endpoint is not a stopped Agent. Read only the recorded evidence. */
export function inspectHostRecords(directory: string, scope: HostScope) {
  const journal = new HostJournal(join(directory, 'events.sqlite'), scope, true);
  try { return journal.snapshot(false); } finally { journal.close(); }
}
