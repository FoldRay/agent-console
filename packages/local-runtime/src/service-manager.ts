import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { ServiceError, ServiceState, serviceOperationLock } from './service-state.ts';
import type { ServiceDefinition, ServiceOperation, ServiceRecord } from './service-state.ts';
import { createServiceBackend } from './service-backend.ts';
import type { ServiceBackend } from './service-backend.ts';
import { connectDaemonControl, readDaemonDescriptor } from './daemon-channel.ts';
import { acquireDaemonLock } from './daemon-store.ts';
import { reconcileService } from './service-recovery.ts';
import { probeServiceCompatibility } from './service-compatibility.ts';
import { migrateServiceData } from './service-migration.ts';
export { ServiceError } from './service-state.ts';
export type BackendFactory = (definition: ServiceDefinition) => ServiceBackend;
const publicRecord = (r: ServiceRecord) => ({ serviceId: r.definition.id, startupMode: 'user', installation: r.installation,
  recoveryInstalled: r.recoveryInstalled, removal: r.removal, desired: r.desired, revision: r.revision, requestId: r.requestId, observation: r.observation, upgrade: r.upgrade ?? null });
function servicePaths(node: string, entry: string, directory: string) {
  if (!isAbsolute(node) || !isAbsolute(entry) || [node, entry, directory].some(s => /[\x00-\x1f\x7f]/.test(s))) throw new ServiceError('invalid_service_paths', 2);
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) throw new ServiceError('unsupported_service_platform', 4);
  try {
    if (!statSync(node).isFile() || !statSync(entry).isFile()) throw new Error();
    return { node: realpathSync(node), entry: realpathSync(entry) };
  } catch { throw new ServiceError('service_entry_missing', 2); }
}
export class ServiceManager {
  readonly directory: string; #backend: BackendFactory;
  constructor(directory: string, backend: BackendFactory = createServiceBackend) { this.directory = resolve(directory); this.#backend = definition => {
    if (definition.platform !== process.platform) throw new ServiceError('service_platform_mismatch', 4);
    return backend(definition);
  }; }
  #open(): ServiceState {
    if (!existsSync(join(this.directory, 'service.sqlite'))) throw new ServiceError('service_not_installed', 2);
    return new ServiceState(this.directory);
  }
  async install(node: string, entry: string): Promise<unknown> {
    const paths = servicePaths(node, entry, this.directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const unlock = serviceOperationLock(this.directory); let state: ServiceState | undefined;
    try {
      state = new ServiceState(this.directory);
      const record = state.prepare({ directory: realpathSync(this.directory), ...paths, platform: process.platform as ServiceDefinition['platform'] });
      const backend = this.#backend(record.definition);
      await backend.installRecovery(); state.recoveryRegistered();
      await backend.install();
      return { ...publicRecord(state.installed()), accepted: true, platformConnection: 'not_checked' };
    } finally { state?.close(); unlock(); }
  }
  async intent(desired: ServiceRecord['desired'], expectedRevision?: number) {
    const state = this.#open(); let record: ServiceRecord;
    try { record = state.desire(desired, expectedRevision); } finally { state.close(); }
    await reconcileService(this.directory, { backend: this.#backend });
    const operation = this.operation(record.requestId);
    return { ...publicRecord(record), accepted: true, completed: operation.status === 'succeeded', operation, query: 'operations inspect ' + record.requestId };
  }
  operation(requestId: string) {
    const state = this.#open();
    try { const operation = state.operation(requestId); if (!operation) throw new ServiceError('service_operation_not_found', 2); return operation; }
    finally { state.close(); }
  }
  async upgrade(node: string, entry: string, timeoutMs = 30000, migrateData = false) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new ServiceError('invalid_service_timeout', 2);
    const target = servicePaths(node, entry, this.directory), state = this.#open();
    try {
      const before = state.require();
      // Probe before committing stop intent. Only explicit, trusted local program paths are executed.
      const fromProfile = await probeServiceCompatibility(before.definition.node, before.definition.entry, migrateData);
      await probeServiceCompatibility(target.node, target.entry);
      const request = state.beginUpgrade(before.definition, target, fromProfile === 'fleet-local-v1' || fromProfile === 'fleet-local-v2' || fromProfile === 'fleet-local-v3' || fromProfile === 'fleet-local-v4' ? fromProfile : null), deadline = Date.now() + timeoutMs;
      const details = { accepted: true, requestId: request.requestId, revision: request.revision, query: 'operations inspect ' + request.requestId, resume: 'daemon upgrade with the same --node and --entry' };
      const result = (record: ServiceRecord) => ({ ...publicRecord(record), ...details, completed: true, dataPreserved: true, restartRequired: true, platformConnection: 'not_checked' });
      do {
        let current = state.require();
        if (current.requestId !== request.requestId) throw new ServiceError('service_operation_superseded', 5, details);
        if (current.upgrade?.phase === 'complete') return result(current);
        await reconcileService(this.directory, { backend: this.#backend });
        current = state.require();
        if (current.upgrade?.phase !== 'draining' || (current.observation?.revision === current.revision && current.observation.phase === 'stopped' && current.observation.active === 0)) {
          let unlockNative: (() => void) | undefined, unlockDaemon: (() => void) | undefined;
          try {
            unlockNative = serviceOperationLock(this.directory);
            try { unlockDaemon = acquireDaemonLock(this.directory); } catch { throw new ServiceError('service_upgrade_busy', 5); }
            current = state.require();
            if (current.requestId !== request.requestId) throw new ServiceError('service_operation_superseded', 5);
            if (current.upgrade?.phase === 'complete') return result(current);
            if (current.upgrade?.phase === 'draining') current = state.advanceUpgrade(request.requestId, 'draining');
            // Each native action is idempotent and ownership checked. Persist only after its acknowledgement.
            while (current.upgrade && current.upgrade.phase !== 'complete') {
              const upgrade = current.upgrade;
              const backend = this.#backend(upgrade.phase.startsWith('remove_') ? upgrade.from : upgrade.to);
              switch (upgrade.phase) {
                case 'remove_primary': await backend.remove(); break;
                case 'remove_recovery': await backend.removeRecovery(); break;
                case 'migrate_data':
                  try { await migrateServiceData(this.directory, upgrade); }
                  catch (error) { throw error instanceof ServiceError ? error : new ServiceError('service_migration_failed', 6); }
                  break;
                case 'install_recovery': await backend.installRecovery(); break;
                case 'install_primary': await backend.install(); break;
                default: throw new ServiceError('service_drain_unconfirmed', 5);
              }
              current = state.advanceUpgrade(request.requestId, upgrade.phase);
            }
            return result(current);
          } catch (error) {
            const code = error instanceof ServiceError ? error.message : 'service_backend_unavailable';
            if (!['service_operation_busy', 'service_upgrade_busy', 'service_uninstall_busy'].includes(code)) {
              state.updateOperation(request.requestId, { status: 'needs_attention', diagnostic: code, nextAttemptAt: 0 });
              throw new ServiceError(code, 6, details);
            }
          } finally { unlockDaemon?.(); unlockNative?.(); }
        }
        const operation = state.operation(request.requestId);
        if (operation?.status === 'needs_attention') throw new ServiceError(operation.diagnostic ?? 'service_upgrade_needs_attention', 6, details);
        if (Date.now() < deadline) await pause(Math.min(100, deadline - Date.now()));
      } while (Date.now() < deadline);
      throw new ServiceError('service_wait_timeout', 5, details);
    } finally { state.close(); }
  }
  async uninstall(timeoutMs = 30000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new ServiceError('invalid_service_timeout', 2);
    const state = this.#open();
    try {
      const request = state.beginUninstall(), deadline = Date.now() + timeoutMs;
      const details = { accepted: true, requestId: request.requestId, revision: request.revision, query: 'operations inspect ' + request.requestId, resume: 'daemon uninstall' };
      do {
        let current = state.require();
        if (current.installation === 'uninstalled') return { ...publicRecord(current), accepted: true, completed: true, dataPreserved: true, platformConnection: 'not_checked' };
        if (current.requestId !== request.requestId) throw new ServiceError('service_operation_superseded', 5, details);
        await reconcileService(this.directory, { backend: this.#backend }); current = state.require();
        if (current.removal === 'registrations' || (current.observation?.revision === current.revision && current.observation.phase === 'stopped' && current.observation.active === 0)) {
          let unlockNative: (() => void) | undefined, unlockDaemon: (() => void) | undefined;
          try {
            unlockNative = serviceOperationLock(this.directory);
            try { unlockDaemon = acquireDaemonLock(this.directory); } catch { throw new ServiceError('service_uninstall_busy', 5); }
            const locked = state.require();
            if (locked.installation === 'uninstalled' && locked.requestId === request.requestId) return { ...publicRecord(locked), accepted: true, completed: true, dataPreserved: true, platformConnection: 'not_checked' };
            state.beginRemoval(request.requestId);
            const backend = this.#backend(current.definition);
            await backend.remove(); await backend.removeRecovery();
            const removed = state.finishUninstall(request.requestId);
            return { ...publicRecord(removed), accepted: true, completed: true, dataPreserved: true, platformConnection: 'not_checked' };
          } catch (error) {
            const code = error instanceof ServiceError ? error.message : 'service_backend_unavailable';
            if (!['service_operation_busy', 'service_uninstall_busy'].includes(code)) {
              state.updateOperation(request.requestId, { status: 'needs_attention', diagnostic: code, nextAttemptAt: 0 });
              throw new ServiceError(code, 6, details);
            }
          } finally { unlockDaemon?.(); unlockNative?.(); }
        }
        const operation = state.operation(request.requestId);
        if (operation?.status === 'needs_attention') throw new ServiceError(operation.diagnostic ?? 'service_uninstall_needs_attention', 6, details);
        if (Date.now() < deadline) await pause(Math.min(100, deadline - Date.now()));
      } while (Date.now() < deadline);
      throw new ServiceError('service_wait_timeout', 5, details);
    } finally { state.close(); }
  }
  async status() {
    let record: ServiceRecord | null = null, operation: ServiceOperation | null = null;
    if (existsSync(join(this.directory, 'service.sqlite'))) {
      const state = new ServiceState(this.directory, {readOnly:true});
      try {
        record = state.get();
        if (record && state.hasOperationHistory()) operation = state.operation(record.requestId);
      } finally { state.close(); }
    }
    // A node launched by pnpm start or pnpm device has no OS service registration.
    let daemon;
    try {
      const client = await connectDaemonControl(readDaemonDescriptor(this.directory));
      try {
        const snapshot = await client.request<{phase:string}>({operation:'daemon.lifecycle', payload:{}});
        daemon = {reachable:true as const, stateSource:'authenticated_ipc', snapshot};
      } finally { client.close(); }
    } catch { daemon = {reachable:false as const, stateSource:'authenticated_ipc', execution:'unknown'}; }
    const status = {stateSource:'local_service_state', observedAt:new Date().toISOString(), platformConnection:'not_checked', daemon};
    if (!record) return {...status, installation:'not_installed'};
    let backend: unknown, recovery: unknown;
    try { recovery = await this.#backend(record.definition).recoveryStatus(); }
    catch { recovery = { registered: null, process: 'unknown', stateSource: 'os_backend' }; }
    try { backend = await this.#backend(record.definition).status(); }
    catch (error) { backend = { stateSource: 'os_backend', registered: null, process: 'unknown', reason: error instanceof ServiceError ? error.message : 'backend_unavailable' }; }
    return { ...publicRecord(record), ...status, observationIsHistorical: true, operation, recovery, backend };
  }
  async wait(request: { revision: number; requestId: string; desired: ServiceRecord['desired'] }, timeoutMs: number) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) throw new ServiceError('invalid_service_timeout', 2);
    const deadline = Date.now() + timeoutMs; const state = this.#open();
    try {
      do {
        const current = state.require();
        if (current.revision !== request.revision || current.requestId !== request.requestId) throw new ServiceError('service_operation_superseded', 5, { accepted: true, requestId: request.requestId, revision: request.revision, query: 'daemon status' });
        if (request.desired === 'stopped' && current.observation?.revision === current.revision && current.observation.phase === 'stopped') return { ...publicRecord(current), accepted: true, completed: true, stateSource: 'persisted_daemon_drain', platformConnection: 'not_checked' };
        if (request.desired === 'running') {
          // Bounded IPC uses a short connection deadline within the caller's wait budget.
          try {
            const remaining = Math.max(1, Math.min(250, Math.floor((deadline - Date.now()) / 2)));
            const client = await connectDaemonControl(readDaemonDescriptor(this.directory), remaining);
            try {
              const r = await client.request<{ revision: number; desired: string; phase: string }>({ operation: 'daemon.lifecycle', payload: {} });
              if (r.revision === request.revision && r.desired === 'running' && r.phase === 'running') { state.updateOperation(request.requestId, { status: 'succeeded', diagnostic: null, nextAttemptAt: 0 }); return { ...publicRecord(current), accepted: true, completed: true, stateSource: 'authenticated_ipc', platformConnection: 'not_checked' }; }
            } finally { client.close(); }
          } catch { /* The durable request remains; only observation is retried. */ }
        }
        if (Date.now() < deadline) await pause(Math.min(100, deadline - Date.now()));
      } while (Date.now() < deadline);
      throw new ServiceError('service_wait_timeout', 5, { accepted: true, requestId: request.requestId, revision: request.revision, query: 'daemon status' });
    } finally { state.close(); }
  }
}
