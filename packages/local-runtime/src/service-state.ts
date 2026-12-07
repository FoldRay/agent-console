import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ServiceError } from './service-error.ts';
export { ServiceError } from './service-error.ts';
export interface ServiceDefinition { id: string; directory: string; node: string; entry: string; platform: 'darwin' | 'linux' | 'win32' }
export interface ServiceUpgrade {
  requestId: string; from: ServiceDefinition; to: ServiceDefinition; previousDesired: 'running' | 'stopped';
  migration?: { fromProfile: 'fleet-local-v1' | 'fleet-local-v2' | 'fleet-local-v3' | 'fleet-local-v4'; toProfile: 'fleet-local-v5'; backupDirectory: string };
  phase: 'draining' | 'remove_primary' | 'remove_recovery' | 'migrate_data' | 'install_recovery' | 'install_primary' | 'complete';
}
export interface ServiceRecord {
  definition: ServiceDefinition; installation: 'installing' | 'installed' | 'uninstalling' | 'uninstalled' | 'upgrading';
  upgrade?: ServiceUpgrade | null;
  removal: 'draining' | 'registrations' | null;
  recoveryInstalled: boolean;
  desired: 'running' | 'stopped'; revision: number; requestId: string;
  observation: { instanceId: string; revision: number; phase: 'starting' | 'running' | 'draining' | 'blocked' | 'stopped'; active: number; at: string } | null;
}
export interface ServiceOperation {
  requestId: string; revision: number; desired: ServiceRecord['desired']; action: 'start' | 'stop' | 'uninstall' | 'upgrade';
  upgrade?: ServiceUpgrade;
  status: 'pending' | 'in_flight' | 'waiting' | 'retry_wait' | 'succeeded' | 'superseded' | 'needs_attention';
  attempts: number; nextAttemptAt: number; diagnostic: string | null; createdAt: string; updatedAt: string;
}
const terminal = new Set<ServiceOperation['status']>(['succeeded', 'superseded']);
/** Installation/intent state only. Never owns or edits the daemon's Task database. */
export class ServiceState {
  #db: DatabaseSync;
  constructor(directory: string, options: { readOnly?: boolean } = {}) {
    this.#db = new DatabaseSync(join(directory, 'service.sqlite'), { timeout: options.readOnly ? 250 : 5000, readOnly: options.readOnly ?? false });
    if (options.readOnly) return;
    try {
      this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS service_state(id INTEGER PRIMARY KEY CHECK(id=1),record TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS service_operations(request_id TEXT PRIMARY KEY, revision INTEGER NOT NULL UNIQUE, record TEXT NOT NULL);`);
      this.#tx(() => { const old = this.get(); if (old) this.#ensureOperation(old); });
    }
    catch (error) { this.#db.close(); throw error; }
  }
  close(): void { this.#db.close(); }
  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  get(): ServiceRecord | null {
    const row = this.#db.prepare('SELECT record FROM service_state WHERE id=1').get();
    return row ? { removal: null, recoveryInstalled: false, upgrade: null, ...JSON.parse(String(row.record)) } : null;
  }
  #save(record: ServiceRecord): ServiceRecord {
    this.#db.prepare('INSERT INTO service_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record').run(JSON.stringify(record)); return record;
  }
  prepare(input: Omit<ServiceDefinition, 'id'>): ServiceRecord {
    return this.#tx(() => {
      const old = this.get();
      if (old) {
        if (old.installation === 'upgrading') throw new ServiceError('service_upgrade_in_progress', 5);
        if (old.installation === 'uninstalling') throw new ServiceError('service_uninstall_in_progress', 5);
        const { id: _id, ...original } = old.definition;
        if (JSON.stringify(original) !== JSON.stringify(input)) throw new ServiceError('service_configuration_conflict', 2);
        if (old.installation === 'uninstalled') {
          const next = this.#save({ ...old, installation: 'installing', removal: null, recoveryInstalled: false, desired: 'stopped', revision: old.revision + 1, requestId: randomUUID(), observation: null });
          this.#ensureOperation(next); return next;
        }
        return old;
      }
      const record = this.#save({ definition: { id: randomUUID(), ...input }, installation: 'installing', removal: null, recoveryInstalled: false, desired: 'stopped', revision: 1, requestId: randomUUID(), observation: null });
      this.#ensureOperation(record); return record;
    });
  }
  recoveryRegistered(): ServiceRecord { return this.#tx(() => { const r = this.require(); if (!['installing', 'installed'].includes(r.installation)) throw new ServiceError('service_uninstall_in_progress', 5); return this.#save({ ...r, recoveryInstalled: true }); }); }
  installed(): ServiceRecord {
    return this.#tx(() => { const r = this.require(); if (!['installing', 'installed'].includes(r.installation)) throw new ServiceError('service_uninstall_in_progress', 5); if (!r.recoveryInstalled) throw new ServiceError('service_recovery_not_installed', 6); return this.#save({ ...r, installation: 'installed' }); });
  }
  require(): ServiceRecord { const r = this.get(); if (!r) throw new ServiceError('service_not_installed', 2); return r; }
  desire(desired: ServiceRecord['desired'], expectedRevision?: number): ServiceRecord {
    return this.#tx(() => {
      if (expectedRevision !== undefined && this.require().revision !== expectedRevision) throw new ServiceError('service_operation_superseded', 5);
      if (this.require().installation === 'upgrading') throw new ServiceError('service_upgrade_in_progress', 5);
      const r = this.require(); if (r.installation === 'uninstalling') throw new ServiceError('service_uninstall_in_progress', 5); if (r.installation !== 'installed') throw new ServiceError('service_install_incomplete', 6);
      if (!r.recoveryInstalled) throw new ServiceError('service_recovery_not_installed', 6);
      if (r.desired === desired) {
        const op = this.#ensureOperation(r);
        if (op.status === 'needs_attention') this.#saveOperation({ ...op, status: 'pending', nextAttemptAt: 0, diagnostic: null, updatedAt: new Date().toISOString() });
        return r;
      }
      const prior = this.#ensureOperation(r);
      if (!terminal.has(prior.status)) this.#saveOperation({ ...prior, status: 'superseded', updatedAt: new Date().toISOString() });
      const next = this.#save({ ...r, desired, revision: r.revision + 1, requestId: randomUUID() });
      this.#ensureOperation(next); return next;
    });
  }
  beginUninstall(): ServiceRecord {
    return this.#tx(() => {
      const r = this.require();
      if (r.installation === 'upgrading') throw new ServiceError('service_upgrade_in_progress', 5);
      if (r.installation === 'uninstalled') return r;
      if (r.installation === 'uninstalling') {
        const op = this.#ensureOperation(r);
        this.#saveOperation({ ...op, status: 'pending', diagnostic: null, nextAttemptAt: 0, updatedAt: new Date().toISOString() }); return r;
      }
      if (r.installation !== 'installed') throw new ServiceError('service_install_incomplete', 6);
      if (!r.recoveryInstalled) throw new ServiceError('service_recovery_not_installed', 6);
      const prior = this.#ensureOperation(r);
      if (!terminal.has(prior.status)) this.#saveOperation({ ...prior, status: 'superseded', updatedAt: new Date().toISOString() });
      const next = this.#save({ ...r, desired: 'stopped', installation: 'uninstalling', removal: 'draining', revision: r.revision + 1, requestId: randomUUID() });
      this.#ensureOperation(next); return next;
    });
  }
  beginRemoval(requestId: string): void {
    this.#tx(() => {
      const r = this.require();
      if (r.requestId !== requestId || r.installation !== 'uninstalling' || r.observation?.revision !== r.revision || r.observation.phase !== 'stopped' || r.observation.active !== 0) throw new ServiceError('service_drain_unconfirmed', 5);
      this.#save({ ...r, removal: 'registrations' });
      const op = this.#ensureOperation(r);
      this.#saveOperation({ ...op, status: 'in_flight', attempts: op.attempts + 1, diagnostic: null, nextAttemptAt: 0, updatedAt: new Date().toISOString() });
    });
  }
  finishUninstall(requestId: string): ServiceRecord {
    return this.#tx(() => {
      const r = this.require(); if (r.requestId !== requestId || r.installation !== 'uninstalling' || r.removal !== 'registrations') throw new ServiceError('service_operation_superseded', 5);
      const next = this.#save({ ...r, installation: 'uninstalled', removal: null, recoveryInstalled: false });
      const op = this.#ensureOperation(r); this.#saveOperation({ ...op, status: 'succeeded', diagnostic: null, nextAttemptAt: 0, updatedAt: new Date().toISOString() }); return next;
    });
  }
  beginUpgrade(from: ServiceDefinition, target: Pick<ServiceDefinition, 'node' | 'entry'>, migrateFrom: 'fleet-local-v1' | 'fleet-local-v2' | 'fleet-local-v3' | 'fleet-local-v4' | null = null): ServiceRecord {
    return this.#tx(() => {
      const r = this.require();
      if (JSON.stringify(r.definition) !== JSON.stringify(from)) throw new ServiceError('service_configuration_conflict', 2);
      if (r.installation === 'upgrading') {
        if (r.upgrade?.to.node !== target.node || r.upgrade.to.entry !== target.entry) throw new ServiceError('service_upgrade_target_conflict', 5);
        if ((r.upgrade.migration?.fromProfile ?? null) !== migrateFrom || (r.upgrade.migration && r.upgrade.migration.toProfile !== 'fleet-local-v5')) throw new ServiceError('service_upgrade_migration_conflict', 5);
        const op = this.#ensureOperation(r);
        if (op.status === 'needs_attention') this.#saveOperation({ ...op, status: 'pending', diagnostic: null, nextAttemptAt: 0, updatedAt: new Date().toISOString() });
        return r;
      }
      if (r.installation !== 'installed' || !r.recoveryInstalled) throw new ServiceError('service_install_incomplete', 6);
      if (r.definition.node === target.node && r.definition.entry === target.entry) {
        if (r.upgrade?.phase === 'complete' && r.requestId === r.upgrade.requestId) return r;
        throw new ServiceError('service_upgrade_same_entry', 2);
      }
      const prior = this.#ensureOperation(r);
      if (!terminal.has(prior.status)) this.#saveOperation({ ...prior, status: 'superseded', updatedAt: new Date().toISOString() });
      const requestId = randomUUID();
      const upgrade: ServiceUpgrade = { requestId, from, to: { ...from, ...target }, previousDesired: r.desired, phase: 'draining' };
      if (migrateFrom) upgrade.migration = { fromProfile: migrateFrom, toProfile: 'fleet-local-v5', backupDirectory: join(from.directory, 'upgrades', requestId) };
      const next = this.#save({ ...r, upgrade, installation: 'upgrading', desired: 'stopped', removal: null, revision: r.revision + 1, requestId, observation: null });
      this.#ensureOperation(next); return next;
    });
  }
  advanceUpgrade(requestId: string, expected: ServiceUpgrade['phase']): ServiceRecord {
    return this.#tx(() => {
      const r = this.require();
      if (r.requestId !== requestId || r.installation !== 'upgrading' || r.upgrade?.phase !== expected) throw new ServiceError('service_operation_superseded', 5);
      if (expected === 'draining' && (r.observation?.revision !== r.revision || r.observation.phase !== 'stopped' || r.observation.active !== 0)) throw new ServiceError('service_drain_unconfirmed', 5);
      const phases: ServiceUpgrade['phase'][] = ['draining', 'remove_primary', 'remove_recovery', ...(r.upgrade.migration ? ['migrate_data' as const] : []), 'install_recovery', 'install_primary', 'complete'];
      const phase = phases[phases.indexOf(expected) + 1];
      if (!phase) throw new ServiceError('service_operation_superseded', 5);
      const upgrade = { ...r.upgrade, phase }, complete = phase === 'complete';
      const next = this.#save({ ...r, upgrade, definition: complete ? upgrade.to : r.definition, installation: complete ? 'installed' : 'upgrading',
        removal: complete ? null : 'registrations', recoveryInstalled: complete, observation: complete ? null : r.observation });
      const op = this.#ensureOperation(r);
      this.#saveOperation({ ...op, upgrade, status: complete ? 'succeeded' : 'in_flight', diagnostic: null, nextAttemptAt: 0,
        attempts: expected === 'draining' ? op.attempts + 1 : op.attempts, updatedAt: new Date().toISOString() });
      return next;
    });
  }
  hasOperationHistory(): boolean { return this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='service_operations'").get() !== undefined; }
  operation(requestId: string): ServiceOperation | null {
    const row = this.#db.prepare('SELECT record FROM service_operations WHERE request_id=?').get(requestId);
    if (!row) return null; const op = JSON.parse(String(row.record));
    return { action: op.desired === 'running' ? 'start' : 'stop', ...op };
  }
  #saveOperation(op: ServiceOperation): ServiceOperation {
    this.#db.prepare('INSERT INTO service_operations VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET record=excluded.record').run(op.requestId, op.revision, JSON.stringify(op)); return op;
  }
  #ensureOperation(r: ServiceRecord): ServiceOperation {
    const prior = this.operation(r.requestId); if (prior) return prior;
    const at = new Date().toISOString();
    return this.#saveOperation({ requestId: r.requestId, revision: r.revision, desired: r.desired, action: r.installation === 'upgrading' ? 'upgrade' : r.installation === 'uninstalling' ? 'uninstall' : r.desired === 'running' ? 'start' : 'stop', ...(r.installation === 'upgrading' && r.upgrade ? { upgrade: r.upgrade } : {}), status: 'pending', attempts: 0, nextAttemptAt: 0, diagnostic: null, createdAt: at, updatedAt: at });
  }
  updateOperation(requestId: string, patch: Pick<ServiceOperation, 'status' | 'diagnostic' | 'nextAttemptAt'>, now = Date.now()): ServiceOperation | null {
    return this.#tx(() => {
      const r = this.require(), op = this.operation(requestId);
      if (!op || r.requestId !== requestId || terminal.has(op.status)) return op;
      return this.#saveOperation({ ...op, ...patch, updatedAt: new Date(now).toISOString() });
    });
  }
  claimOperation(requestId: string, now = Date.now()): ServiceOperation | null {
    return this.#tx(() => {
      const r = this.require(), op = this.operation(requestId);
      if (!op || r.requestId !== requestId || terminal.has(op.status) || op.status === 'needs_attention' || op.nextAttemptAt > now) return null;
      return this.#saveOperation({ ...op, status: 'in_flight', attempts: op.attempts + 1, nextAttemptAt: 0, diagnostic: null, updatedAt: new Date(now).toISOString() });
    });
  }
  /** Stop cannot commit between the intent read and a synchronous admission/claim transaction. */
  admission<T>(work: (allowed: boolean) => T): T {
    return this.#tx(() => { const r = this.get(); return work(r === null || (r.installation === 'installed' && r.desired === 'running')); });
  }
  observe(instanceId: string, revision: number, phase: NonNullable<ServiceRecord['observation']>['phase'], active: number): void {
    this.#tx(() => {
      const r = this.get(); if (!r || r.revision !== revision) return;
      const prior = r.observation;
      if (prior?.instanceId === instanceId && prior.revision === revision && prior.phase === phase && prior.active === active) return;
      this.#save({ ...r, observation: { instanceId, revision, phase, active, at: new Date().toISOString() } });
      if (phase === 'stopped' && r.desired === 'stopped' && r.installation === 'installed') {
        const op = this.#ensureOperation(r);
        if (!terminal.has(op.status)) this.#saveOperation({ ...op, status: 'succeeded', diagnostic: null, nextAttemptAt: 0, updatedAt: new Date().toISOString() });
      }
    });
  }
}
/** Serializes native service registration/start commands; automatically released on process death. */
export function serviceOperationLock(directory: string): () => void {
  const db = new DatabaseSync(join(directory, 'service-operation-lock.sqlite'), { timeout: 0 });
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch { db.close(); throw new ServiceError('service_operation_busy', 5); }
  return () => { try { db.exec('ROLLBACK'); } finally { db.close(); } };
}
