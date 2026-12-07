import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { ServiceError } from './service-error.ts';

/** Bump the profile when stored data can no longer be opened by every release sharing it. */
export const serviceCompatibility = { serviceUpgradeProtocol: 1, dataProfile: 'fleet-local-v5', nodeMajor: 24 } as const;

export async function probeServiceCompatibility(node: string, entry: string, allowLegacy = false): Promise<string> {
  const output = await new Promise<string>((resolve, reject) => {
    execFile(node, [entry, '--service-info'], { shell: false, windowsHide: true, timeout: 10000, maxBuffer: 16384, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(new ServiceError('service_upgrade_probe_failed', 2));
      else resolve(stdout);
    });
  });
  let value: typeof serviceCompatibility;
  try { value = JSON.parse(output); } catch { throw new ServiceError('service_upgrade_probe_failed', 2); }
  if (!value || value.serviceUpgradeProtocol !== serviceCompatibility.serviceUpgradeProtocol || ![serviceCompatibility.dataProfile, ...(allowLegacy ? ['fleet-local-v1', 'fleet-local-v2', 'fleet-local-v3', 'fleet-local-v4'] : [])].includes(value.dataProfile) || value.nodeMajor !== 24) throw new ServiceError('service_upgrade_incompatible', 2);
  return value.dataProfile;
}

/** A managed daemon must not bypass the explicit offline upgrade by opening old stores. */
export function assertServiceDataCompatible(directory: string): void {
  for (const [name, expected] of [['daemon.sqlite', 8], ['execution-grants.sqlite', 2]] as const) {
    const path = join(directory, name);
    if (!existsSync(path)) continue;
    if (!lstatSync(path).isFile()) throw new ServiceError('service_data_incompatible', 6);
    const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
    try {
      if (db.prepare('PRAGMA user_version').get()?.user_version !== expected) throw new ServiceError('service_data_migration_required', 6);
    } finally { db.close(); }
  }
}
