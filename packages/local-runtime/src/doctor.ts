import { assertServiceDataCompatible } from './service-compatibility.ts';
import { ServiceError } from './service-error.ts';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HostControlError, readObservationTransport, readExecutionTransport, EXECUTION_ACK_FRESH_MS } from '@agent-console/contracts';
import type { DaemonCommand, ObservationTransportStatus, ExecutionTransportStatus } from '@agent-console/contracts';
import { ServiceState } from './service-state.ts';
import type { ServiceRecord, ServiceDefinition } from './service-state.ts';
import { createServiceBackend, validateDefinition } from './service-backend.ts';
import type { ServiceBackend } from './service-backend.ts';
import { connectDaemonControl, readDaemonDescriptor } from './daemon-channel.ts';
export interface DoctorCheck {
  id: string; status: 'pass' | 'warn' | 'fail' | 'skipped'; required: boolean; code: string;
  source: 'runtime' | 'filesystem_access' | 'service_database' | 'os_backend' | 'authenticated_ipc' | 'historical_agent_probe' | 'implementation_scope';
  nextAction: string | null;
}
interface Reader { request(command: DaemonCommand): Promise<unknown>; close(): void }
interface DoctorOptions {
  backend?: (definition: ServiceDefinition) => Pick<ServiceBackend, 'status' | 'recoveryStatus'>;
  connect?: (directory: string) => Promise<Reader>;
}
interface AgentView { registrationId: string; enabled: boolean; entryStatus: 'entry_checked' | 'unavailable'; historical: true }
const phases = ['starting', 'running', 'draining', 'blocked', 'stopped'];
const operationStates = ['pending', 'in_flight', 'waiting', 'retry_wait', 'succeeded', 'superseded', 'needs_attention'];
function recordValid(r: ServiceRecord): boolean {
  try {
    validateDefinition(r.definition);
    if (r.installation === 'upgrading') {
      if (!r.upgrade || r.upgrade.requestId !== r.requestId || r.desired !== 'stopped' || !['draining', 'remove_primary', 'remove_recovery', 'migrate_data', 'install_recovery', 'install_primary'].includes(r.upgrade.phase)) return false;
      validateDefinition(r.upgrade.from); validateDefinition(r.upgrade.to);
    }
    return ['installing', 'installed', 'uninstalling', 'uninstalled', 'upgrading'].includes(r.installation) &&
      ['running', 'stopped'].includes(r.desired) && typeof r.recoveryInstalled === 'boolean' &&
      Number.isSafeInteger(r.revision) && r.revision > 0 && typeof r.requestId === 'string' && r.requestId.length > 0 && r.requestId.length <= 128 && !/[\x00-\x1f\x7f]/.test(r.requestId) &&
      (r.removal === null || ['draining', 'registrations'].includes(r.removal));
  } catch { return false; }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_response');
  return value as Record<string, unknown>;
}
/** Read-only checks. No migrations, native mutations, Agent probes or model requests. */
export async function diagnoseLocal(directory: string, options: DoctorOptions = {}) {
  directory = resolve(directory);
  const checks: DoctorCheck[] = [], agents: AgentView[] = [];
  const add = (id: string, status: DoctorCheck['status'], required: boolean, code: string, source: DoctorCheck['source'], nextAction: string | null = null) => checks.push({ id, status, required, code, source, nextAction });
  let state: ServiceState | undefined, record: ServiceRecord | null = null;
  let observation:ObservationTransportStatus|null=null;
  let execution:ExecutionTransportStatus|null=null,executionIdle=false;
  let primaryProcess: string | undefined;
  const supported = ['darwin', 'linux', 'win32'].includes(process.platform);
  add('runtime.os', supported ? 'pass' : 'fail', true, supported ? 'os_family_supported' : 'unsupported_os_family', 'runtime', supported ? null : 'Use a supported Windows, macOS or Linux host.');
  const nodeSupported = process.versions.node.split('.')[0] === '24';
  add('runtime.node', nodeSupported ? 'pass' : 'fail', true, nodeSupported ? 'node_major_supported' : 'unsupported_node_major', 'runtime', nodeSupported ? null : 'Run the CLI with Node 24.');
  try {
    if (!statSync(directory).isDirectory()) throw new Error();
    accessSync(directory, constants.R_OK | constants.W_OK);
    add('data.access', 'pass', true, 'directory_access_available', 'filesystem_access');
  } catch { add('data.access', 'fail', true, 'directory_access_unavailable', 'filesystem_access', 'Check --data-dir and access for the service owner; doctor does not create or repair directories.'); }
  try {
    if (existsSync(join(directory, 'service.sqlite'))) {
      state = new ServiceState(directory, { readOnly: true });
      record = state.get();
      if (record && !recordValid(record)) throw new Error();
    }
    if (record) add('service.database', 'pass', true, 'service_state_readable', 'service_database');
    else add('service.database', 'skipped', false, 'service_not_installed', 'service_database');
  } catch { record = null; add('service.database', 'fail', true, 'service_state_unreadable', 'service_database', 'Inspect the retained service database; do not delete task records to bypass this failure.'); }
  try {
    if (record) {
      try {
        assertServiceDataCompatible(directory);
        add('data.compatibility', 'pass', true, 'service_data_compatible', 'service_database');
      } catch (error) {
        const code = error instanceof ServiceError ? error.message : 'service_data_unreadable';
        add('data.compatibility', 'fail', true, code, 'service_database', 'Use the new CLI daemon upgrade --migrate-data with stable new --node and --entry paths; resume an interrupted upgrade with its original target. Doctor does not migrate data.');
      }
      const upgradeAction = 'Inspect the current operation and repeat daemon upgrade with the same --node and --entry to continue.';
      add('service.installation', record.installation === 'installed' ? 'pass' : 'fail', true, 'service_' + record.installation, 'service_database', record.installation === 'installed' ? null : record.installation === 'upgrading' ? upgradeAction : record.installation === 'uninstalling' ? 'Inspect the current operation and repeat daemon uninstall to finish cleanup.' : 'Complete daemon install before starting the service.');
      const matches = record.definition.platform === process.platform;
      add('service.platform', matches ? 'pass' : 'fail', true, matches ? 'service_platform_matches' : 'service_platform_mismatch', 'service_database', matches ? null : 'Use the service data on its original operating system.');
      try {
        if (realpathSync(directory) !== realpathSync(record.definition.directory)) throw new Error();
        add('service.directory', 'pass', true, 'service_directory_matches', 'filesystem_access');
      } catch { add('service.directory', 'fail', true, 'service_directory_mismatch', 'filesystem_access', 'Use the original installation data directory.'); }
      try {
        for (const path of [record.definition.node, record.definition.entry]) { if (!statSync(path).isFile()) throw new Error(); accessSync(path, constants.R_OK); }
        if (process.platform !== 'win32') accessSync(record.definition.node, constants.X_OK);
        add('service.entry', 'pass', true, 'service_entry_accessible', 'filesystem_access');
      } catch { add('service.entry', 'fail', true, 'service_entry_unavailable', 'filesystem_access', 'Restore the fixed Node and daemon entry paths; doctor does not execute them.'); }
      try {
        if (!state!.hasOperationHistory()) add('service.operation', 'warn', false, 'legacy_operation_history_unavailable', 'service_database', 'Re-run daemon install to upgrade the service; doctor does not migrate it.');
        else {
          const op = state!.operation(record.requestId);
          const valid = op && operationStates.includes(op.status) && op.revision === record.revision;
          add('service.operation', !valid || op.status === 'needs_attention' ? 'fail' : op.status === 'succeeded' ? 'pass' : 'warn', true,
            !valid ? 'service_operation_invalid' : op.status === 'needs_attention' ? 'service_operation_needs_attention' : op.status === 'succeeded' ? 'service_operation_completed_historically' : 'service_operation_pending', 'service_database', 'Use operations inspect with the current request ID for details.');
        }
      } catch { add('service.operation', 'fail', true, 'service_operation_unreadable', 'service_database', 'Inspect the retained operation history without clearing it.'); }
      add('service.recovery_intent', record.recoveryInstalled ? 'pass' : 'fail', true, record.recoveryInstalled ? 'recovery_registration_recorded' : 'recovery_registration_required', 'service_database', record.recoveryInstalled ? null : record.installation === 'upgrading' ? upgradeAction : 'Re-run daemon install to register the independent recovery entry.');
      if (matches && supported && record.installation !== 'uninstalled') {
        try {
          const backend = (options.backend ?? createServiceBackend)(record.definition);
          await Promise.all([{ id: 'service.native', read: () => backend.status() }, { id: 'service.recovery_native', read: () => backend.recoveryStatus() }].map(async ({ id: key, read }) => {
            try {
              const native = await read();
              if (key === 'service.native') primaryProcess = native.process;
              const recoveryInactive = key === 'service.recovery_native' && record!.definition.platform === 'linux' && native.process === 'inactive';
              const known = !recoveryInactive && native.registered === true && ['running', 'inactive'].includes(native.process);
              add(key, known ? 'pass' : 'fail', true, native.registered === false ? 'native_registration_missing' : recoveryInactive ? 'recovery_timer_inactive' : known ? 'native_registration_observed' : 'native_state_unknown', 'os_backend', known ? null : 'Inspect daemon status and the current-user service manager before retrying a management command.');
            } catch { add(key, 'fail', true, 'native_query_failed', 'os_backend', 'Inspect the service manager and owned registration files; doctor never reinstalls them.'); }
          }));
        } catch { for (const id of ['service.native', 'service.recovery_native']) add(id, 'fail', true, 'native_backend_unavailable', 'os_backend', 'Check the current-user service manager availability.'); }
      } else for (const id of ['service.native', 'service.recovery_native']) add(id, 'skipped', false, 'native_query_not_applicable', 'os_backend');
    } else add('service.details', 'skipped', false, 'service_state_required', 'service_database');
    let client: Reader | undefined;
    try {
      client = await (options.connect ?? (async dir => connectDaemonControl(readDaemonDescriptor(dir), 500)))(directory);
      const live = object(await client.request({ operation: 'daemon.lifecycle', payload: {} }));
      if (!phases.includes(String(live.phase)) || (live.revision!==null&&!Number.isSafeInteger(live.revision)) || !['running', 'stopped'].includes(String(live.desired))) throw new Error();
      observation=readObservationTransport(live.observation);
      execution=readExecutionTransport(live.execution);
      const matches = record ? live.revision === record.revision && live.desired === record.desired : live.revision === null;
      const ready = matches && live.desired === 'running' && live.phase === 'running';
      executionIdle = ready && live.active === 0;
      const mismatch = record ? 'daemon_intent_mismatch' : 'daemon_service_intent_unavailable';
      const code = ready ? 'daemon_ready' : !matches ? mismatch : live.phase === 'blocked' ? 'daemon_execution_blocked' : 'daemon_not_ready';
      add('daemon.ipc', ready ? 'pass' : 'fail', true, code, 'authenticated_ipc', ready ? null : 'Inspect daemon status and pending executions; do not assume an unknown execution has stopped.');
      try {
        const page = object(await client.request({ operation: 'agent.list', payload: { afterRegistrationId: null, limit: 64 } }));
        if (!Array.isArray(page.items) || page.items.length > 64 || !(page.nextAfterRegistrationId === null || typeof page.nextAfterRegistrationId === 'string')) throw new Error();
        const views = page.items.map(item => {
          const row = object(item), probe = object(row.probe);
          if (typeof row.registrationId !== 'string' || !row.registrationId.length || row.registrationId.length > 128 || /[\x00-\x1f\x7f]/.test(row.registrationId) || typeof row.enabled !== 'boolean' || !['entry_checked', 'unavailable'].includes(String(probe.status))) throw new Error();
          return { registrationId: row.registrationId, enabled: row.enabled, entryStatus: probe.status as AgentView['entryStatus'], historical: true as const };
        });
        agents.push(...views);
        const enabled = agents.filter(a => a.enabled);
        add('agents.entries', 'warn', false, page.nextAfterRegistrationId !== null ? 'agent_scan_truncated' : !enabled.length ? 'no_enabled_agents' : enabled.some(a => a.entryStatus === 'unavailable') ? 'agent_entry_unavailable_historically' : 'agent_compatibility_unverified', 'historical_agent_probe', 'Use agents list/inspect for details; explicit agents refresh updates an entry probe, not full compatibility.');
      } catch { add('agents.entries', 'warn', false, 'agent_query_failed', 'authenticated_ipc', 'Retry agents list when the daemon is reachable.'); }
    } catch (error) {
      const offline = !client && ((error instanceof HostControlError && ['host_disconnected', 'control_unavailable'].includes(error.message)) || (error instanceof Error && 'code' in error && error.code === 'ENOENT'));
      const stopped = offline && primaryProcess === 'inactive' && record?.installation === 'installed' && record.desired === 'stopped' && record.observation?.revision === record.revision && record.observation.phase === 'stopped' && record.observation.active === 0;
      add('daemon.ipc', stopped ? 'pass' : 'fail', true, stopped ? 'daemon_offline_after_recorded_stop' : error instanceof HostControlError && ['unauthorized', 'scope_mismatch'].includes(error.message) ? 'daemon_ipc_identity_rejected' : 'daemon_ipc_unavailable', stopped ? 'service_database' : 'authenticated_ipc', stopped ? 'Use daemon start only when you want the node to accept work.' : 'Inspect daemon status and the current operation; historical observations do not prove current readiness.');
      add('agents.entries', 'skipped', false, 'agent_query_requires_daemon', 'historical_agent_probe');
    } finally { client?.close(); }
    if (record && state) {
      try {
        const current = state.require();
        if (JSON.stringify(current.upgrade) !== JSON.stringify(record.upgrade) || ['revision', 'requestId', 'installation', 'removal', 'desired', 'recoveryInstalled'].some(key => current[key as keyof ServiceRecord] !== record[key as keyof ServiceRecord])) add('service.consistency', 'fail', true, 'service_snapshot_changed', 'service_database', 'Run doctor again after the concurrent service operation settles.');
        else add('service.consistency', 'pass', true, 'service_intent_unchanged', 'service_database');
      } catch { add('service.consistency', 'fail', true, 'service_snapshot_unavailable', 'service_database', 'Inspect the service database and retry doctor.'); }
    }
  } finally { state?.close(); }
  if(observation){
    const normal=['online','disabled','unpaired','stopped'].includes(observation.state);
    add('platform.observation',normal?'pass':'warn',false,'observation_'+observation.state,'authenticated_ipc',normal?null:observation.state==='authorization_required'?'Inspect platform status and renew or re-pair this device.':'Inspect platform status for the retry time and connection diagnostic.');
  }else add('platform.observation','skipped',false,'observation_status_unknown','implementation_scope','Read platform status from a running, updated daemon.');
  if(execution){
    const normal=['online','disabled','unpaired','stopped'].includes(execution.state);
    add('platform.execution',normal?'pass':'warn',false,'execution_'+execution.state,'authenticated_ipc',normal?null:execution.state==='authorization_required'?'Inspect platform status and renew or re-pair this device.':'Inspect platform status for the retry time and execution connection diagnostic.');
    const age=execution.lastAckAt?Date.now()-Date.parse(execution.lastAckAt):Infinity;
    const fresh=age>=0&&age<=EXECUTION_ACK_FRESH_MS;
    const acknowledged=execution.state==='online'&&execution.catalogAcknowledged&&fresh;
    const count=execution.acknowledgedAgents.length;
    const code=execution.state!=='online'?'execution_catalog_not_online':!fresh?'execution_ack_stale':!execution.catalogAcknowledged?'execution_catalog_unconfirmed':!count?'execution_no_published_agents':'execution_catalog_confirmed';
    add('execution.catalog',acknowledged&&count?'pass':'warn',false,code,'authenticated_ipc',acknowledged&&count?null:'Inspect platform status and execution list; register/authorize only the intended Agent and workspaces. No grants are changed by doctor.');
    const available=acknowledged&&count>0&&executionIdle&&!checks.some(c=>c.id==='service.consistency'&&c.status==='fail');
    add('execution.capacity',available?'pass':'warn',false,available?'execution_slot_observed_available':!acknowledged||!count?'execution_capacity_unconfirmed':'execution_slot_not_available','authenticated_ipc',available?null:'Check daemon status and existing tasks; an occupied or unknown execution must be reconciled before dispatch.');
  }else add('platform.execution','skipped',false,'execution_status_unknown','implementation_scope','Read platform status from a running, updated daemon.');
  checks.sort((a, b) => a.id.localeCompare(b.id));
  return { scope: 'local' as const, healthy: !checks.some(c => c.required && c.status === 'fail'), observedAt: new Date().toISOString(), platformConnection: 'not_checked' as const, observation, execution, service: record ? { installation: record.installation, desired: record.desired, revision: record.revision, requestId: record.requestId, removal: record.removal } : null, checks, agents,
    limitations: ['Execution status is a local authenticated observation of the latest platform ACK, not a fresh cloud permission or real-model compatibility check.', 'Filesystem access checks do not verify future writes, disk capacity or full Windows ACL safety.', 'Entry paths are inspected without executing the installed Node or daemon; runtime compatibility is not proven.', 'Agent entry checks are historical; at most one page of 64 records is read, with no refresh or model calls.', 'Native service queries are bounded to 10 seconds each; IPC connection and each request to 500 milliseconds.'] };
}
