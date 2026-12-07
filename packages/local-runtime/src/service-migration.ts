import { backup, DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DaemonStore } from './daemon-store.ts';
import { ExecutionGrantStore } from './execution-grants.ts';
import { ServiceError } from './service-error.ts';
import type { ServiceUpgrade } from './service-state.ts';

const databases = [{ name: 'daemon.sqlite', target: 8 }, { name: 'execution-grants.sqlite', target: 2 }] as const;
interface BackupManifest { requestId: string; fromProfile: string; toProfile: string; databases: { name: string; version: number | null }[] }
function fail(code: string): never { throw new ServiceError('service_migration_' + code, 6); }
function regularFile(path: string) { if (!lstatSync(path).isFile()) fail('unsafe_path'); }
function openRead(path: string) { regularFile(path); return new DatabaseSync(path, { readOnly: true, timeout: 1000 }); }
function version(db: DatabaseSync): number {
  if (db.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok') || db.prepare('PRAGMA foreign_key_check').all().length) fail('invalid_database');
  return Number(db.prepare('PRAGMA user_version').get()!.user_version);
}
function stopped(db: DatabaseSync) {
  const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (table('start_commands') && db.prepare("SELECT 1 FROM start_commands WHERE coalesce(json_extract(receipt,'$.status'),'') NOT IN ('exit_recorded','rejected') LIMIT 1").get()) fail('execution_unknown');
  if (table('hosts')) {
    // A rejected admission can leave a registration, but it never created a native process.
    const rejected = table('start_commands') ? "AND NOT EXISTS (SELECT 1 FROM start_commands c WHERE json_extract(c.receipt,'$.scope.hostInstanceId')=hosts.host_id AND json_extract(c.receipt,'$.scope.attemptId')=hosts.attempt_id AND json_extract(c.receipt,'$.scope.sessionBindingId')=json_extract(hosts.scope,'$.sessionBindingId') AND json_extract(c.receipt,'$.status')='rejected')" : '';
    if (db.prepare(`SELECT 1 FROM hosts WHERE status!='exit_recorded' ${rejected} LIMIT 1`).get()) fail('execution_unknown');
  }
}
function inspect(path: string, target: number, daemon: boolean): number | null {
  if (!existsSync(path)) return null;
  const db = openRead(path);
  try {
    const current = version(db);
    if (!Number.isInteger(current) || current < 0 || current > target) fail('incompatible');
    if (daemon) stopped(db);
    return current;
  } finally { db.close(); }
}
function publish(path: string, manifest: BackupManifest) {
  const temp = path + '.partial';
  const fd = openSync(temp, 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(manifest, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  if (process.platform !== 'win32') { const dir = openSync(dirname(path), 'r'); try { fsyncSync(dir); } finally { closeSync(dir); } }
}

/** Caller holds the native-operation and daemon locks, after both old registrations were removed. */
export async function migrateServiceData(directory: string, upgrade: ServiceUpgrade): Promise<void> {
  const migration = upgrade.migration;
  if (upgrade.phase !== 'migrate_data' || !migration || !['fleet-local-v1', 'fleet-local-v2', 'fleet-local-v3', 'fleet-local-v4'].includes(migration.fromProfile) || migration.toProfile !== 'fleet-local-v5') fail('invalid_request');
  const root = realpathSync(directory), backupDirectory = join(root, 'upgrades', upgrade.requestId);
  if (!/^[\da-f-]{36}$/.test(upgrade.requestId) || migration.backupDirectory !== backupDirectory) fail('invalid_request');
  for (const path of [join(root, 'upgrades'), backupDirectory]) {
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
    if (!lstatSync(path).isDirectory()) fail('unsafe_path');
  }
  const manifestPath = join(backupDirectory, 'manifest.json');
  let manifest: BackupManifest;
  if (existsSync(manifestPath)) {
    regularFile(manifestPath);
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { fail('invalid_backup'); }
    if (manifest.requestId !== upgrade.requestId || manifest.fromProfile !== migration.fromProfile || manifest.toProfile !== migration.toProfile || !Array.isArray(manifest.databases) || manifest.databases.length !== databases.length) fail('invalid_backup');
  } else {
    manifest = { requestId: upgrade.requestId, fromProfile: migration.fromProfile, toProfile: migration.toProfile, databases: databases.map(({ name, target }) => ({ name, version: inspect(join(root, name), target, name === 'daemon.sqlite') })) };
    // Finish every backup before publishing the manifest or opening a source for migration.
    for (const item of manifest.databases) {
      if (item.version === null) continue;
      const source = openRead(join(root, item.name)), destination = join(backupDirectory, item.name), temp = destination + '.partial';
      try {
        if (existsSync(temp)) { regularFile(temp); rmSync(temp); }
        await backup(source, temp);
        chmodSync(temp, 0o600);
        const fd = openSync(temp, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
        if (existsSync(destination)) { regularFile(destination); rmSync(destination); }
        renameSync(temp, destination);
      } finally { source.close(); }
    }
    publish(manifestPath, manifest);
  }
  // Validate the complete immutable backup set and all source versions before changing either DB.
  for (const [i, item] of manifest.databases.entries()) {
    const expected = databases[i]!;
    if (item.name !== expected.name || (item.version !== null && (!Number.isInteger(item.version) || item.version < 0 || item.version > expected.target))) fail('invalid_backup');
    const current = inspect(join(root, expected.name), expected.target, expected.name === 'daemon.sqlite');
    if (item.version === null) { if (current !== null) fail('source_changed'); continue; }
    if (current !== item.version && current !== expected.target) fail('source_changed');
    const saved = join(backupDirectory, expected.name);
    if (!existsSync(saved)) fail('invalid_backup');
    const db = openRead(saved); try { if (version(db) !== item.version) fail('invalid_backup'); } finally { db.close(); }
  }
  for (const item of manifest.databases) {
    if (item.version === null) continue;
    const path = join(root, item.name);
    if (item.name === 'daemon.sqlite') new DaemonStore(path).close();
    else new ExecutionGrantStore(path).close();
  }
}
