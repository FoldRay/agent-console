import {workspaceProtectedDirectories} from '@agent-console/contracts';
/** Legacy policy retained as the isolation probe baseline; it does not restrict outside reads. */
export function codexDevelopmentSandbox(cwd: string) {
  return { type: 'workspaceWrite' as const, writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
}
interface ProbeTransport { send(value: unknown): void; messages: AsyncIterable<unknown> }
interface ProbeCommand { command: string[]; cwd: string; timeoutMs: number; permissionProfile?: string }
const linuxNetwork = {enabled:true,proxy_url:'http://127.0.0.1:0',enable_socks5:false,socks_url:'socks5://127.0.0.1:0',enable_socks5_udp:false,allow_upstream_proxy:false,dangerously_allow_non_loopback_proxy:false,dangerously_allow_all_unix_sockets:false,mode:'limited',domains:{},unix_sockets:{},allow_local_binding:false};
const linuxProxy = {enabled:true,domains:{},unix_sockets:{},allow_local_binding:false,allow_upstream_proxy:false};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
function matches(actual:unknown,expected:Record<string,unknown>,nullable:readonly string[]=[]):boolean {
  if(!record(actual)||Object.keys(actual).some(k=>!Object.hasOwn(expected,k)&&!(nullable.includes(k)&&actual[k]===null)))return false;
  return Object.entries(expected).every(([k,v])=>record(v)?record(actual[k])&&Object.keys(actual[k]).length===0:actual[k]===v);
}
/** Inspect native effective configuration, not just the requested CLI arguments. */
export function codexNetworkConfigurationMatches(config:unknown,profile:string,platform:NodeJS.Platform=process.platform):boolean {
  if(platform!=='linux')return true;
  if(!record(config)||config.default_permissions!==profile||!record(config.permissions)||!record(config.features))return false;
  const selected=config.permissions[profile];
  return record(selected)&&selected.extends==null&&matches(selected.network,linuxNetwork,['mitm'])&&matches(config.features.network_proxy,linuxProxy);
}
const inlineToml=(value:Record<string,unknown>)=>'{'+Object.entries(value).map(([k,v])=>`${k}=${record(v)?'{}':JSON.stringify(v)}`).join(',')+'}';
/** Only initializes and executes a bounded local command. Never creates threads or model turns. */
export async function executeCodexSandboxProbe(transport: ProbeTransport, input: ProbeCommand): Promise<{ exitCode: number; stdout: string; failure?: { exitCode: number; diagnostic: string } } > {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 100 || input.timeoutMs > 30000 || !input.command.length) throw Error('invalid_probe_command');
  const iterator = transport.messages[Symbol.asyncIterator]();
  const deadline = performance.now() + input.timeoutMs + 5000;
  async function response(id: number): Promise<Record<string, unknown>> {
    while (true) {
      const remaining = deadline - performance.now(); if (remaining <= 0) throw Error('sandbox_probe_timeout');
      let timer: ReturnType<typeof setTimeout> | undefined;
      let next: IteratorResult<unknown>;
      try { next = await Promise.race([iterator.next(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('sandbox_probe_timeout')), remaining); })]); }
      finally { clearTimeout(timer); }
      if (next.done) throw Error('sandbox_probe_transport_closed');
      const message = next.value;
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw Error('sandbox_probe_protocol_invalid');
      const row = message as Record<string, unknown>;
      if (Object.hasOwn(row, 'method')) {
        if (Object.hasOwn(row, 'id') || typeof row.method !== 'string') throw Error('sandbox_probe_unexpected_request');
        continue;
      }
      if (row.id !== id) throw Error('sandbox_probe_response_mismatch');
      if (Object.hasOwn(row, 'error')) throw Error('sandbox_probe_native_rejected');
      if (!row.result || typeof row.result !== 'object' || Array.isArray(row.result)) throw Error('sandbox_probe_protocol_invalid');
      return row.result as Record<string, unknown>;
    }
  }
  transport.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent_fleet_isolation_probe', version: '1' }, capabilities: { experimentalApi: true } } });
  await response(1);
  transport.send({ method: 'initialized', params: {} });
  let commandId=2;
  if(input.permissionProfile&&process.platform==='linux'){
    transport.send({id:2,method:'config/read',params:{cwd:input.cwd,includeLayers:false}});
    if(!codexNetworkConfigurationMatches((await response(2)).config,input.permissionProfile,'linux'))throw Error('sandbox_probe_network_policy_mismatch');
    commandId=3;
  }
  transport.send({ id: commandId, method: 'command/exec', params: { command: input.command, cwd: input.cwd, timeoutMs: input.timeoutMs, outputBytesCap: 32768, ...(input.permissionProfile ? { permissionProfile: input.permissionProfile } : { sandboxPolicy: codexDevelopmentSandbox(input.cwd) }) } });
  const result = await response(commandId);
  if (!Number.isSafeInteger(result.exitCode) || typeof result.stdout !== 'string' || result.stdout.length > 32768 || typeof result.stderr !== 'string') throw Error('sandbox_probe_result_invalid');
  return { exitCode: result.exitCode as number, stdout: result.stdout, ...(result.exitCode !== 0 ? { failure: { exitCode: result.exitCode as number, diagnostic: /sandbox_apply|sandbox_init/.test(result.stderr) ? 'sandbox_unavailable' : /EACCES|EPERM|Permission denied|Operation not permitted/.test(result.stderr) ? 'command_permission_denied' : /Cannot find module|ERR_MODULE_NOT_FOUND/.test(result.stderr) ? 'runtime_unavailable' : 'command_failed' } } : {}) };
}

/** Process-local native configuration; never writes the user's config.toml. */
export function codexRestrictedPermissionArgs(profile: string, cwd: string, runtimeReadRoots: readonly string[], scratchDirectory?: string, platform:NodeJS.Platform=process.platform): string[] {
  if (!/^fleet_[a-z0-9_]{1,64}$/.test(profile)) throw Error('invalid_permission_profile');
  const absolute = (path: string) => typeof path === 'string' && !/[\x00-\x1f\x7f]/.test(path) && (/^\/.+/.test(path) || /^[A-Za-z]:[\\/].+/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path));
  if (!absolute(cwd) || runtimeReadRoots.some(root => !absolute(root)) || (scratchDirectory !== undefined && !absolute(scratchDirectory))) throw Error('invalid_permission_root');
  const sharedTemps = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'];
  if (platform === 'darwin' && [cwd, scratchDirectory].some(path => path !== undefined && sharedTemps.some(root => path === root || path.startsWith(root + '/')))) throw Error('sandbox_shared_temp_workspace_unsupported');
  const entries = new Map<string, string>([[':root', 'deny'], [':minimal', 'read'], [':tmpdir', 'deny'], [':slash_tmp', 'deny']]);
  // Seatbelt's minimal runtime policy includes shared temporary paths. Deny
  // descendants explicitly: denying only the directory does not exclude them.
  if (platform === 'darwin') for (const root of sharedTemps) entries.set(root + '/**', 'deny');
  for (const root of runtimeReadRoots) entries.set(root, 'read');
  entries.set(cwd, 'write');
  if (scratchDirectory) { entries.delete(':tmpdir'); entries.set(scratchDirectory, 'write'); }
  for (const name of workspaceProtectedDirectories) entries.set(cwd.replace(/[\\/]$/, '') + '/' + name, 'read');
  const filesystem = [...entries].map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(',');
  return ['-c', `permissions.${profile}={filesystem={${filesystem}},network=${platform==='linux'?inlineToml(linuxNetwork):'{enabled=false}'}}`, '-c', `default_permissions=${JSON.stringify(profile)}`,...(platform==='linux'?['-c',`features.network_proxy=${inlineToml(linuxProxy)}`]:[]),
    // Native shell environment filtering drops the inherited TMPPREFIX. Set it
    // in the command environment so zsh heredocs stay inside this attempt.
    ...(platform==='darwin'&&scratchDirectory?['-c',`shell_environment_policy.set.TMPPREFIX=${JSON.stringify(scratchDirectory.replace(/\/$/,'')+'/zsh')}`]:[])];
}
