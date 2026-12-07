import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parseExecutionCatalog, optionalToolProfile } from '@agent-console/contracts';
import type { DeviceSummary, ExecutionCatalog } from '@agent-console/contracts';
import type { DeviceRegistry } from './device-registry.ts';

import type { ExecutionResource } from '@agent-console/orchestration/runtime/ports';
export type { ExecutionResource, ExecutionTaskTarget } from '@agent-console/orchestration/runtime/ports';
export class ExecutionDirectory {
  readonly db: DatabaseSync; readonly devices: DeviceRegistry;
  constructor(db: DatabaseSync, devices: DeviceRegistry) {
    this.db=db;this.devices=devices;
    db.exec(`CREATE TABLE IF NOT EXISTS execution_agents(device TEXT NOT NULL,registration TEXT NOT NULL,revision INTEGER NOT NULL,record TEXT NOT NULL,published INTEGER NOT NULL,PRIMARY KEY(device,registration));
      CREATE TABLE IF NOT EXISTS execution_resources(id TEXT PRIMARY KEY,device TEXT NOT NULL,team TEXT NOT NULL,registration TEXT NOT NULL,workspace TEXT NOT NULL,record TEXT NOT NULL,UNIQUE(device,registration,workspace));
      CREATE INDEX IF NOT EXISTS execution_resources_team ON execution_resources(team);`);
  }
  apply(device: DeviceSummary, input: ExecutionCatalog) {
    const catalog = parseExecutionCatalog(input);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.db.prepare('SELECT * FROM execution_agents WHERE device=?').all(device.id);
      for (const agent of catalog.agents) {
        const canonical = JSON.stringify({ ...agent, workspaceIds: [...agent.workspaceIds].sort() });
        const old = prior.find(row => row.registration === agent.registrationId);
        if (old && (Number(old.revision) > agent.grantRevision || Number(old.revision) === agent.grantRevision && (!old.published || old.record !== canonical))) throw new Error('execution_catalog_conflict');
        this.db.prepare('INSERT INTO execution_agents VALUES(?,?,?,?,1) ON CONFLICT(device,registration) DO UPDATE SET revision=excluded.revision,record=excluded.record,published=1').run(device.id,agent.registrationId,agent.grantRevision,canonical);
      }
      for (const old of prior) if (!catalog.agents.some(agent => agent.registrationId === old.registration)) this.db.prepare('UPDATE execution_agents SET published=0 WHERE device=? AND registration=?').run(device.id,old.registration!);
      const existing = this.db.prepare('SELECT * FROM execution_resources WHERE device=?').all(device.id);
      for (const row of existing) {
        const resource: ExecutionResource = JSON.parse(String(row.record));
        resource.published = false;
        this.db.prepare('UPDATE execution_resources SET record=? WHERE id=?').run(JSON.stringify(resource),resource.id);
      }
      for (const agent of catalog.agents) for (const workspaceId of agent.workspaceIds) {
        const old = existing.find(row => row.registration === agent.registrationId && row.workspace === workspaceId);
        const resource: ExecutionResource = { ...optionalToolProfile(agent), id: old ? String(old.id) : `fleet-device-${randomUUID()}`, deviceId: device.id, teamId: device.teamId, registrationId: agent.registrationId, workspaceId, agentRevision: agent.agentRevision, grantRevision: agent.grantRevision, kind: agent.kind, version: agent.version, published: true };
        this.db.prepare('INSERT INTO execution_resources VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record').run(resource.id,device.id,device.teamId,agent.registrationId,workspaceId,JSON.stringify(resource));
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  get(teamId: string, id: string): ExecutionResource | null {
    const row = this.db.prepare('SELECT record FROM execution_resources WHERE team=? AND id=?').get(teamId,id);
    return row ? JSON.parse(String(row.record)) : null;
  }
  list(teamId: string) {
    return this.db.prepare('SELECT record FROM execution_resources WHERE team=? ORDER BY rowid').all(teamId).flatMap(row => {
      const resource: ExecutionResource = JSON.parse(String(row.record));
      try {
        const device = this.devices.executionDevice(resource.deviceId,teamId);
        return [{ ...resource, deviceName: device.name, platform: device.platform }];
      } catch { return []; }
    });
  }
}
