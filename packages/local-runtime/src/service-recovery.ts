import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createServiceBackend } from './service-backend.ts';
import type { ServiceBackend } from './service-backend.ts';
import { ServiceError, ServiceState, serviceOperationLock } from './service-state.ts';
import type { ServiceDefinition, ServiceOperation } from './service-state.ts';
import { connectDaemonControl, readDaemonDescriptor } from './daemon-channel.ts';
export interface LifecycleObservation { revision: number; desired: string; phase: string }
export interface RecoveryOptions {
  backend?: (definition: ServiceDefinition) => ServiceBackend;
  observe?: (directory: string) => Promise<LifecycleObservation | null>;
  now?: () => number;
}
async function observeDaemon(directory: string): Promise<LifecycleObservation | null> {
  try {
    const client = await connectDaemonControl(readDaemonDescriptor(directory), 500);
    try { return await client.request<LifecycleObservation>({ operation: 'daemon.lifecycle', payload: {} }); }
    finally { client.close(); }
  } catch { return null; }
}
const permanent = new Set(['service_registration_conflict', 'service_registration_missing', 'service_platform_mismatch', 'unsupported_service_platform', 'invalid_service_paths', 'service_user_unavailable']);
/** One bounded reconciliation pass. Native effects are serialized; intent writes remain independent. */
export async function reconcileService(directory: string, options: RecoveryOptions = {}): Promise<ServiceOperation | null> {
  if (!existsSync(join(directory, 'service.sqlite'))) throw new ServiceError('service_not_installed', 2);
  const state = new ServiceState(directory); let unlock: (() => void) | undefined;
  const now = options.now ?? Date.now;
  try {
    const initial = state.require();
    if (initial.installation === 'uninstalled' || initial.removal === 'registrations') return state.operation(initial.requestId);
    const op = state.operation(initial.requestId)!;
    if (op.status === 'needs_attention' || op.nextAttemptAt > now() || (initial.installation === 'installed' && initial.recoveryInstalled && ['succeeded', 'superseded'].includes(op.status))) return op;
    try { unlock = serviceOperationLock(directory); }
    catch (error) { if (error instanceof ServiceError && error.message === 'service_operation_busy') return state.operation(state.require().requestId); throw error; }
    const record = state.require(), requestId = record.requestId;
    if (record.installation === 'uninstalled' || record.removal === 'registrations') return state.operation(requestId);
    const update = (status: ServiceOperation['status'], diagnostic: string | null, delay: number) => state.updateOperation(requestId, { status, diagnostic, nextAttemptAt: delay ? now() + delay : 0 }, now());
    // Recheck after acquiring the lock; another reconciler may already have finished.
    const current = state.operation(requestId)!;
    if (current.status === 'needs_attention' || current.nextAttemptAt > now() || (record.installation === 'installed' && record.recoveryInstalled && ['succeeded', 'superseded'].includes(current.status))) return current;
    try {
      if (record.definition.platform !== process.platform) throw new ServiceError('service_platform_mismatch', 4);
      const backend = (options.backend ?? createServiceBackend)(record.definition);
      if (!record.recoveryInstalled || record.installation === 'installing') {
        // The recovery entry can exist even when its install acknowledgement was lost.
        const recovery = await backend.recoveryStatus();
        if (recovery.registered !== true) return update('needs_attention', 'service_recovery_not_installed', 0);
        state.recoveryRegistered();
        if (record.installation === 'installing') { await backend.install(); state.installed(); }
      }
      const refreshed = state.require();
      if (refreshed.requestId !== requestId) return state.operation(requestId);
      if (record.desired === 'stopped' && refreshed.observation?.revision === record.revision && refreshed.observation.phase === 'stopped') return record.installation === 'upgrading' ? update('waiting', 'service_upgrade_ready', 0) : record.installation === 'uninstalling' ? update('waiting', 'service_uninstall_ready', 0) : update('succeeded', null, 0);
      const live = await (options.observe ?? observeDaemon)(directory);
      if (live) {
        if (record.desired === 'running' && live.revision === record.revision && live.desired === 'running' && live.phase === 'running') return update('succeeded', null, 0);
        return update('waiting', 'daemon_reconciling', 30000);
      }
      const native = await backend.status();
      if (native.registered === false) return update('needs_attention', 'service_registration_missing', 0);
      if (native.registered !== true || native.process !== 'inactive') return update('waiting', native.process === 'running' ? 'daemon_ipc_unavailable' : 'service_state_unknown', 30000);
      const claimed = state.claimOperation(requestId, now());
      if (!claimed) return state.operation(requestId);
      await backend.start();
      return update('waiting', 'awaiting_daemon_observation', 30000);
    } catch (error) {
      const code = error instanceof ServiceError ? error.message : 'service_backend_unavailable';
      if (permanent.has(code) || (error instanceof ServiceError && error.exitCode === 4)) return update('needs_attention', code, 0);
      const latest = state.operation(requestId)!;
      // Count failed probes too, so a persistent query failure cannot spin at a fixed short delay.
      if (latest.status !== 'in_flight') state.claimOperation(requestId, now());
      const attempts = state.operation(requestId)!.attempts;
      return update('retry_wait', code, Math.min(300000, 10000 * 2 ** Math.min(5, Math.max(0, attempts - 1))));
    }
  } finally { unlock?.(); state.close(); }
}
