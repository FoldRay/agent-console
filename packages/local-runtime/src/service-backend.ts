import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, lstatSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, win32, posix } from 'node:path';
import { ServiceError } from './service-state.ts';
import type { ServiceDefinition } from './service-state.ts';
export interface NativeResult { code: number; stdout: string }
export type NativeExecutor = (file: string, args: string[], input?: string) => Promise<NativeResult>;
export const executeNative: NativeExecutor = (file, args, input) => new Promise((resolve, reject) => {
  const child = execFile(file, args, { shell: false, windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
    if (error && (typeof error.code !== 'number' || error.killed)) reject(new ServiceError('service_backend_unavailable', 6));
    else resolve({ code: error ? Number(error.code) : 0, stdout });
  });
  child.stdin?.on('error', () => {}); child.stdin?.end(input ?? '');
});
export interface BackendStatus { backend: string; registered: boolean | null; process: 'running' | 'inactive' | 'unknown'; stateSource: 'os_backend'; observedAt: string }
interface NativeService { remove(): Promise<void>; install(): Promise<void>; start(): Promise<void>; status(): Promise<BackendStatus> }
export interface ServiceBackend extends NativeService { installRecovery(): Promise<void>; recoveryStatus(): Promise<BackendStatus>; removeRecovery(): Promise<void> }
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
// systemd ExecStart has its own quoting and specifier/environment expansion, not shell syntax.
const unitArgument = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, () => '$$') + '"';
export function windowsArgument(s: string): string { return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"'; }
export function serviceName(d: ServiceDefinition): string { return 'com.foldray.agent-console.' + d.id; }
export function validateDefinition(d: ServiceDefinition): void {
  const path = d.platform === 'win32' ? win32 : posix;
  if (!/^[a-f0-9-]{36}$/.test(d.id) || !['darwin', 'linux', 'win32'].includes(d.platform) ||
    [d.directory, d.node, d.entry].some(s => !path.isAbsolute(s) || /[\x00-\x1f\x7f]/.test(s))) throw new ServiceError('invalid_service_paths', 2);
}
export function serviceManifest(d: ServiceDefinition, recovery = false): string {
  validateDefinition(d); const name = serviceName(d) + (recovery ? '.recovery' : ''); const args = [d.node, d.entry, recovery ? '--service-reconcile' : '--service', d.directory];
  if (d.platform === 'darwin') return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${args.map(a => `<string>${xml(a)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/>${recovery ? '<key>StartInterval</key><integer>30</integer>' : '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>'}
<key>AbandonProcessGroup</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>WorkingDirectory</key><string>${xml(d.directory)}</string>
<key>StandardOutPath</key><string>${xml(join(d.directory, recovery ? 'service-recovery.stdout.log' : 'service.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(d.directory, recovery ? 'service-recovery.stderr.log' : 'service.stderr.log'))}</string>
</dict></plist>\n`;
  if (d.platform === 'linux') return `[Unit]\nDescription=Agent Console user daemon ${d.id}\n[Service]\nType=${recovery ? 'oneshot' : 'exec'}\nExecStart=${args.map(unitArgument).join(' ')}\nRestart=${recovery ? 'no' : 'on-failure'}\nRestartSec=10\nKillMode=process\nUMask=0077\n[Install]\nWantedBy=default.target\n`;
  return JSON.stringify({ name, ...(recovery ? { recovery: true } : {}), node: d.node, arguments: args.slice(1).map(windowsArgument).join(' '), directory: d.directory });
}
function ownedFile(path: string, content: string, create: boolean): void {
  try {
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink() || readFileSync(path, 'utf8') !== content) throw new ServiceError('service_registration_conflict', 6);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    if (!create) throw new ServiceError('service_registration_missing', 6);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  }
}
function ownedIfPresent(path: string, content: string): boolean {
  try { ownedFile(path, content, false); return true; }
  catch (error) { if (error instanceof ServiceError && error.message === 'service_registration_missing') return false; throw error; }
}
function removeOwnedFile(path: string, content: string): void { if (ownedIfPresent(path, content)) unlinkSync(path); }
// Script text is constant. User-controlled paths are data from stdin, never PowerShell source.
export const taskSchedulerScript = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
 $p = [Console]::In.ReadToEnd() | ConvertFrom-Json
 $s = New-Object -ComObject 'Schedule.Service'; $s.Connect(); $folder = $s.GetFolder('\\')
 $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $task = $null
 try { $task = $folder.GetTask($p.name) } catch { if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw } }
 $marker = 'AgentFleet:' + $p.name + ':' + $p.directory
 if ($task) {
  $d = $task.Definition
  if ($d.RegistrationInfo.Description -ne $marker -or $d.Principal.UserId -ne $sid -or $d.Principal.LogonType -ne 3 -or $d.Principal.RunLevel -ne 0 -or $d.Actions.Count -ne 1 -or $d.Actions.Item(1).Path -ne $p.node -or $d.Actions.Item(1).Arguments -ne $p.arguments -or $d.Actions.Item(1).WorkingDirectory -ne $p.directory -or $d.Settings.MultipleInstances -ne 2) { throw 'registration_conflict' }
 }
 if ($p.operation -eq 'install' -and !$task) {
  $d = $s.NewTask(0); $d.RegistrationInfo.Description = $marker
  $d.Principal.UserId = $sid; $d.Principal.LogonType = 3; $d.Principal.RunLevel = 0
  $trigger = $d.Triggers.Create(9); $trigger.UserId = $sid
  if ($p.recovery) { $repeat = $d.Triggers.Create(1); $repeat.StartBoundary = (Get-Date).AddSeconds(5).ToString('yyyy-MM-ddTHH:mm:ss'); $repeat.Repetition.Interval = 'PT1M' }
  $d.Settings.Enabled = $true; $d.Settings.Hidden = $true; $d.Settings.MultipleInstances = 2
  $d.Settings.ExecutionTimeLimit = 'PT0S'; $d.Settings.RestartCount = 3; $d.Settings.RestartInterval = 'PT1M'
  $d.Settings.DisallowStartIfOnBatteries = $false; $d.Settings.StopIfGoingOnBatteries = $false
  $a = $d.Actions.Create(0); $a.Path = $p.node; $a.Arguments = $p.arguments; $a.WorkingDirectory = $p.directory
  $task = $folder.RegisterTaskDefinition($p.name, 2, $d, $null, $null, 3, $null)
 }
 if ($p.operation -eq 'remove' -and $task) {
  if (!$p.recovery -and ($task.State -eq 4 -or $task.State -eq 2)) { throw 'uninstall_busy' }
  if (!$p.recovery -and $task.State -eq 0) { throw 'state_unknown' }
  if ($p.recovery) { $task.Enabled = $false; $task.Stop(0) }
  $folder.DeleteTask($p.name, 0); $task = $null
 }
 if ($p.operation -eq 'start') { if (!$task) { throw 'registration_missing' }; $null = $task.Run($null) }
 @{registered=($null -ne $task); state=$(if ($task) { [int]$task.State } else { 0 })} | ConvertTo-Json -Compress
} catch {
 $reason = $_.Exception.GetBaseException().Message
 if ($reason -eq 'registration_conflict' -or $reason -eq 'registration_missing' -or $reason -eq 'uninstall_busy' -or $reason -eq 'state_unknown') { @{error=$reason} | ConvertTo-Json -Compress }
 else { [Console]::Error.WriteLine('Fleet Task Scheduler operation failed') }
 exit 1
}
`;
export interface BackendOptions { execute?: NativeExecutor; home?: string; uid?: number; systemRoot?: string; configHome?: string }
export function createServiceBackend(d: ServiceDefinition, options: BackendOptions = {}): ServiceBackend {
  const primary = nativeService(d, options, false), recovery = nativeService(d, options, true);
  return { remove: () => primary.remove(), removeRecovery: () => recovery.remove(), install: () => primary.install(), start: () => primary.start(), status: () => primary.status(),
    installRecovery: () => recovery.install(), recoveryStatus: () => recovery.status() };
}
export function recoveryTimer(d: ServiceDefinition): string {
  validateDefinition(d);
  return `[Unit]\nDescription=Agent Console service recovery ${d.id}\n[Timer]\nOnStartupSec=5s\nOnUnitInactiveSec=30s\nAccuracySec=1s\nUnit=${serviceName(d)}.recovery.service\n[Install]\nWantedBy=timers.target\n`;
}
function nativeService(d: ServiceDefinition, options: BackendOptions, recovery: boolean): NativeService {
  validateDefinition(d); const execute = options.execute ?? executeNative; const name = serviceName(d) + (recovery ? '.recovery' : ''); const home = options.home ?? homedir();
  const result = (backend: string, registered: boolean | null, process: BackendStatus['process']): BackendStatus => ({ backend, registered, process, stateSource: 'os_backend', observedAt: new Date().toISOString() });
  async function required(file: string, args: string[], input?: string) { const r = await execute(file, args, input); if (r.code !== 0) throw new ServiceError('service_backend_failed', 6); return r; }
  if (d.platform === 'darwin') {
    const uid = options.uid ?? process.getuid?.(); if (uid === undefined) throw new ServiceError('service_user_unavailable', 4);
    const domain = `gui/${uid}`, target = `${domain}/${name}`, file = join(home, 'Library', 'LaunchAgents', name + '.plist'), content = serviceManifest(d, recovery);
    async function loaded(): Promise<boolean> {
      // Only a known missing-service result in a reachable user domain proves absence.
      await required('/bin/launchctl', ['print', domain]);
      const r = await execute('/bin/launchctl', ['print', target]);
      if (r.code === 0) {
        const source = r.stdout.split('\n').map(line => /^\s*path = (.+)$/.exec(line)?.[1]).find(Boolean);
        if (source !== file) throw new ServiceError('service_registration_conflict', 6);
        return true;
      }
      if (r.code === 113) return false;
      throw new ServiceError('service_state_unknown', 6);
    }
    return {
      async remove() {
        const owned = ownedIfPresent(file, content);
        if (await loaded()) {
          if (!owned) throw new ServiceError('service_registration_conflict', 6);
          await required('/bin/launchctl', ['bootout', target]);
          if (await loaded()) throw new ServiceError('service_uninstall_busy', 5);
        }
        removeOwnedFile(file, content);
      },
      async install() { ownedFile(file, content, true); const loaded = await execute('/bin/launchctl', ['print', target]); if (loaded.code !== 0) await required('/bin/launchctl', ['bootstrap', domain, file]); },
      async start() { ownedFile(file, content, false); await required('/bin/launchctl', ['kickstart', target]); },
      async status() { ownedFile(file, content, false); const r = await execute('/bin/launchctl', ['print', target]); return result('launchd', r.code === 0 ? true : null, r.code === 0 && /\bstate = running\b/.test(r.stdout) ? 'running' : r.code === 0 && /\bstate = (not running|waiting|exited)\b/.test(r.stdout) ? 'inactive' : 'unknown'); },
    };
  }
  if (d.platform === 'linux') {
    const configHome = options.configHome ?? (options.home ? join(home, '.config') : process.env.XDG_CONFIG_HOME || join(home, '.config'));
    if (!posix.isAbsolute(configHome)) throw new ServiceError('invalid_service_paths', 2);
    const unit = name + '.service', file = join(configHome, 'systemd', 'user', unit), content = serviceManifest(d, recovery);
    const timer = name + '.timer', timerFile = join(configHome, 'systemd', 'user', timer);
    async function removeUnit(target: string, owned: boolean, expectedPath: string): Promise<void> {
      const r = await required('/usr/bin/systemctl', ['--user', 'show', target, '--property=LoadState,ActiveState,FragmentPath', '--no-pager']);
      const fields = Object.fromEntries(r.stdout.trim().split('\n').map(line => line.split('=')));
      if (fields.LoadState === 'not-found' && fields.ActiveState === 'inactive') return;
      if (fields.LoadState !== 'loaded' || !['active', 'inactive', 'failed'].includes(fields.ActiveState ?? '')) throw new ServiceError('service_state_unknown', 6);
      if (!owned || fields.FragmentPath !== expectedPath) throw new ServiceError('service_registration_conflict', 6);
      await required('/usr/bin/systemctl', ['--user', 'disable', target]);
      await required('/usr/bin/systemctl', ['--user', 'stop', target]);
    }
    return {
      async remove() {
        const owned = ownedIfPresent(file, content), timerOwned = recovery ? ownedIfPresent(timerFile, recoveryTimer(d)) : false;
        // Clear stale unit cache after a prior process died between unlink and reload.
        await required('/usr/bin/systemctl', ['--user', 'daemon-reload']);
        if (recovery) await removeUnit(timer, timerOwned, timerFile);
        await removeUnit(unit, owned, file);
        if (recovery) removeOwnedFile(timerFile, recoveryTimer(d));
        removeOwnedFile(file, content);
        await required('/usr/bin/systemctl', ['--user', 'daemon-reload']);
      },
      async install() {
        ownedFile(file, content, true);
        if (recovery) ownedFile(timerFile, recoveryTimer(d), true);
        await required('/usr/bin/systemctl', ['--user', 'daemon-reload']);
        await required('/usr/bin/systemctl', recovery ? ['--user', 'enable', '--now', timer] : ['--user', 'enable', unit]);
      },
      async start() { ownedFile(file, content, false); await required('/usr/bin/systemctl', ['--user', 'start', unit]); },
      async status() { ownedFile(file, content, false); if (recovery) ownedFile(timerFile, recoveryTimer(d), false); const r = await execute('/usr/bin/systemctl', ['--user', 'show', recovery ? timer : unit, '--property=LoadState,ActiveState', '--no-pager']); if (r.code !== 0) return result('systemd-user', null, 'unknown');
        const fields = Object.fromEntries(r.stdout.trim().split('\n').map(line => line.split('='))); return result('systemd-user', fields.LoadState === 'loaded', fields.ActiveState === 'active' ? 'running' : ['inactive', 'failed'].includes(fields.ActiveState ?? '') ? 'inactive' : 'unknown'); },
    };
  }
  const root = options.systemRoot ?? process.env.SystemRoot;
  if (!root || !win32.isAbsolute(root)) throw new ServiceError('service_backend_unavailable', 4);
  const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'); const config = JSON.parse(serviceManifest(d, recovery));
  async function task(operation: string) { const r = await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', taskSchedulerScript], JSON.stringify({ ...config, operation }));
    if (r.code !== 0) {
      let code = 'service_backend_failed';
      try { const v = JSON.parse(r.stdout.replace(/^\uFEFF/, '')); if (['registration_conflict', 'registration_missing', 'uninstall_busy', 'state_unknown'].includes(v.error)) code = 'service_' + v.error; } catch { /* Native output is never exposed. */ }
      throw new ServiceError(code, code === 'service_uninstall_busy' ? 5 : 6);
    }
    try { const v = JSON.parse(r.stdout.replace(/^\uFEFF/, '')); if (typeof v.registered !== 'boolean' || !Number.isInteger(v.state) || v.state < 0 || v.state > 4) throw new Error(); return v as { registered: boolean; state: number }; } catch { throw new ServiceError('invalid_backend_response', 6); } }
  return { async remove() { await task('remove'); }, async install() { await task('install'); }, async start() { await task('start'); }, async status() { const r = await task('status'); return result('task-scheduler', r.registered, r.state === 4 ? 'running' : r.state === 3 ? 'inactive' : 'unknown'); } };
}
