import type { DatabaseSync } from 'node:sqlite';
import type { AgentRegistrationInput, RegisteredStartInput } from '@agent-console/contracts';
import type { WorkspaceStore } from './workspace-store.ts';
import {pinRuntimeReadRoots,runtimeReadSummary,runtimeReadRootCurrent} from './runtime-read-roots.ts';
import type {RuntimeReadRoot} from './runtime-read-roots.ts';
export class AgentRegistrationError extends Error {}
export interface AgentProbe {
  status: 'entry_checked' | 'unavailable'; compatibility: 'unverified'; version: string | null;
  adapterVersion: string; resolvedFile: string | null; fingerprint: string | null; diagnostic: string | null; checkedAt: string;
}
export interface AgentSandboxCheck {
  scope:'codex_command_sandbox_v3'|'claude_bash_sandbox_v1'; status:'passed'|'failed'|'unsupported'; diagnostic:string|null;
  registrationRevision:number; nativeVersion:string|null; adapterVersion:string;
  platform:string; arch:string; nodeVersion:string; checkedAt:string;
}
export interface AgentRegistration extends AgentRegistrationInput { enabled: boolean; revision: number; probe: AgentProbe; removal?: { requestedAt: string; completedAt: string | null }; sandboxCheck?:AgentSandboxCheck;runtimeReadRoots?:RuntimeReadRoot[] }
function currentRegistration(value:AgentRegistration):AgentRegistration {
  const check=value.sandboxCheck;
  // Older clients can preserve unknown JSON fields while changing a registration.
  // A receipt must still match its binding when read, not only when initially stored.
  if(check&&(check.scope!==(value.agentKind==='codex'?'codex_command_sandbox_v3':'claude_bash_sandbox_v1')||!value.enabled||check.registrationRevision!==value.revision||check.nativeVersion!==value.probe.version||check.adapterVersion!==value.probe.adapterVersion||
    check.platform!==process.platform||check.arch!==process.arch||check.nodeVersion!==process.version)){
    const {sandboxCheck:_check,...rest}=value;return rest;
  }
  return value;
}
export interface AgentStartBinding { registrationId: string; revision: number; snapshot: AgentRegistration; request: RegisteredStartInput }
export const agentSchema = `
CREATE TABLE IF NOT EXISTS agent_registrations(registration_id TEXT PRIMARY KEY,config TEXT NOT NULL,record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_starts(command_id TEXT PRIMARY KEY REFERENCES start_commands(command_id),registration_id TEXT NOT NULL REFERENCES agent_registrations(registration_id),record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_audit(seq INTEGER PRIMARY KEY,registration_id TEXT NOT NULL,kind TEXT NOT NULL,record TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS agent_last_disable ON agent_audit(registration_id,seq DESC) WHERE kind='disabled';
`;
export class AgentStore {
  #db: DatabaseSync; #workspaces: WorkspaceStore;
  constructor(db: DatabaseSync, workspaces: WorkspaceStore) { this.#db = db; this.#workspaces = workspaces; }
  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.#db.exec('COMMIT'); return value; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  get(id: string): AgentRegistration {
    const row = this.#db.prepare('SELECT record FROM agent_registrations WHERE registration_id=?').get(id);
    if (!row) throw new AgentRegistrationError('agent_not_registered');
    return currentRegistration(JSON.parse(String(row.record)));
  }
  /** Registration config is immutable; an explicit disable ends the old owner's terminal grant. */
  permitsPersonalTerminal(agent: AgentRegistration, grantedRevision: number): boolean {
    if (!agent.enabled || agent.removal || grantedRevision > agent.revision) return false;
    if (grantedRevision === agent.revision) return true;
    const row = this.#db.prepare(`SELECT json_extract(record,'$.value.revision') AS revision FROM agent_audit
      WHERE registration_id=? AND kind='disabled' ORDER BY seq DESC LIMIT 1`).get(agent.registrationId);
    return !row || Number(row.revision) < grantedRevision;
  }
  matching(config: AgentRegistrationInput): AgentRegistration | null {
    const row = this.#db.prepare('SELECT config,record FROM agent_registrations WHERE registration_id=?').get(config.registrationId);
    if (!row) return null;
    if (row.config !== JSON.stringify(config)) throw new AgentRegistrationError('registration_conflict');
    return currentRegistration(JSON.parse(String(row.record)));
  }
  #save(value: AgentRegistration, kind: string): AgentRegistration {
    this.#db.prepare('UPDATE agent_registrations SET record=? WHERE registration_id=?').run(JSON.stringify(value), value.registrationId);
    const { resolvedFile: _file, fingerprint: _fingerprint, ...probe } = value.probe;
    const summary = { registrationId: value.registrationId, agentKind: value.agentKind, workspaceIds: value.workspaceIds, enabled: value.enabled, revision: value.revision, probe, ...(value.removal?{removal:value.removal}:{}), ...(value.sandboxCheck?{sandboxCheck:value.sandboxCheck}:{}),...(value.runtimeReadRoots?{runtimeRead:runtimeReadSummary(value.runtimeReadRoots)}:{}) };
    this.#db.prepare('INSERT INTO agent_audit(registration_id,kind,record) VALUES(?,?,?)').run(value.registrationId, kind, JSON.stringify({ at: new Date().toISOString(), value: summary }));
    return value;
  }
  register(config: AgentRegistrationInput, probe: AgentProbe): AgentRegistration {
    return this.#tx(() => {
      const prior = this.matching(config); if (prior) return prior;
      for (const workspaceId of config.workspaceIds) if (!this.#workspaces.grant(workspaceId).enabled) throw new AgentRegistrationError('workspace_disabled');
      const value: AgentRegistration = { ...config, enabled: true, revision: 1, probe };
      this.#db.prepare('INSERT INTO agent_registrations(registration_id,config,record) VALUES(?,?,?)').run(config.registrationId, JSON.stringify(config), JSON.stringify(value));
      return this.#save(value, 'registered');
    });
  }
  disable(id: string): AgentRegistration {
    return this.#tx(() => {
      const value = this.get(id); if (!value.enabled) return value;
      const {sandboxCheck:_check,...rest}=value;
      return this.#save({ ...rest, enabled: false, revision: value.revision + 1 }, 'disabled');
    });
  }
  enable(id: string, expectedRevision: number, probe: AgentProbe): AgentRegistration {
    return this.#tx(() => {
      const prior = this.get(id);
      if (prior.revision !== expectedRevision) throw new AgentRegistrationError('registration_changed');
      if (prior.removal) throw new AgentRegistrationError('agent_removed');
      if (prior.enabled) return prior;
      for (const id of prior.workspaceIds) if (!this.#workspaces.grant(id).enabled) throw new AgentRegistrationError('workspace_disabled');
      const { sandboxCheck: _check, ...rest } = prior;
      return this.#save({ ...rest, probe, enabled: probe.status === 'entry_checked', revision: prior.revision + 1 },
        probe.status === 'entry_checked' ? 'enabled' : 'enable_failed');
    });
  }
  /** Disables admission and retains the registration permanently for history/replay. */
  unregister(id: string, stopped: (hostId: string) => boolean): AgentRegistration {
    return this.#tx(() => {
      let value = this.get(id);
      if (!value.removal) {
        const { sandboxCheck: _check, ...rest } = value;
        value = this.#save({ ...rest, enabled: false, revision: value.revision + 1,
          removal: { requestedAt: new Date().toISOString(), completedAt: null } }, 'removal_requested');
      }
      return this.#finishRemoval(value, stopped);
    });
  }
  reconcileRemovals(stopped: (hostId: string) => boolean): void {
    this.#tx(() => {
      const rows = this.#db.prepare("SELECT registration_id FROM agent_registrations WHERE json_extract(record,'$.removal.requestedAt') IS NOT NULL AND json_extract(record,'$.removal.completedAt') IS NULL").all();
      for (const row of rows) this.#finishRemoval(this.get(String(row.registration_id)), stopped);
    });
  }
  #finishRemoval(value: AgentRegistration, stopped: (hostId: string) => boolean): AgentRegistration {
    if (!value.removal || value.removal.completedAt) return value;
    // Missing/corrupt execution evidence must never look like an idle registration.
    const starts = this.#db.prepare(`SELECT c.receipt,h.host_id FROM agent_starts a
      LEFT JOIN start_commands c USING(command_id)
      LEFT JOIN hosts h ON h.host_id=json_extract(c.receipt,'$.scope.hostInstanceId')
      WHERE a.registration_id=?`).iterate(value.registrationId);
    for (const row of starts) {
      if (!row.receipt) return value;
      const receipt = JSON.parse(String(row.receipt));
      if (receipt.status === 'rejected') continue;
      if (!row.host_id || !stopped(String(row.host_id))) return value;
    }
    return this.#save({ ...value, revision: value.revision + 1,
      removal: { ...value.removal, completedAt: new Date().toISOString() } }, 'removed');
  }
  configureRuntimeReads(id:string,expectedRevision:number,paths:readonly string[]):AgentRegistration {
    return this.#tx(()=>{
      const prior=this.get(id);
      if(prior.revision!==expectedRevision)throw new AgentRegistrationError('registration_changed');
      if(!prior.enabled)throw new AgentRegistrationError('agent_disabled');
      let roots:RuntimeReadRoot[];
      try{roots=pinRuntimeReadRoots(paths);}catch{throw new AgentRegistrationError('invalid_runtime_read_roots');}
      if(JSON.stringify(prior.runtimeReadRoots??[])===JSON.stringify(roots))return prior;
      const {sandboxCheck:_check,...rest}=prior;
      return this.#save({...rest,runtimeReadRoots:roots,revision:prior.revision+1},'runtime_reads_configured');
    });
  }
  runtimeReads(id:string) {
    const value=this.get(id),roots=value.runtimeReadRoots??[];
    return {registrationId:id,revision:value.revision,enabled:value.enabled,...runtimeReadSummary(roots),
      roots:roots.map(root=>({path:root.path,kind:root.kind,status:runtimeReadRootCurrent(root)?'current' as const:'changed' as const})),
      scope:'local_runtime_read_configuration' as const};
  }
  recordProbe(id: string, expectedRevision: number, probe: AgentProbe): AgentRegistration {
    return this.#tx(() => {
      const prior = this.get(id);
      if (prior.revision !== expectedRevision) throw new AgentRegistrationError('registration_changed');
      if (prior.removal) throw new AgentRegistrationError('agent_removed');
      const changed = JSON.stringify({ ...prior.probe, checkedAt: '' }) !== JSON.stringify({ ...probe, checkedAt: '' });
      const {sandboxCheck,...rest}=prior;
      return this.#save({ ...rest, ...(!changed&&sandboxCheck?{sandboxCheck}:{}), probe, revision: prior.revision + (changed ? 1 : 0) }, 'probed');
    });
  }
  beginSandboxCheck(id:string,expectedRevision:number):AgentRegistration {
    return this.#tx(()=>{
      const prior=this.get(id);
      if(prior.revision!==expectedRevision)throw new AgentRegistrationError('registration_changed');
      if(!prior.enabled)throw new AgentRegistrationError('agent_disabled');
      const {sandboxCheck:_check,...rest}=prior;
      return this.#save(rest,'sandbox_check_started');
    });
  }
  recordSandboxCheck(id:string,expectedRevision:number,check:AgentSandboxCheck):AgentRegistration {
    return this.#tx(()=>{
      const prior=this.get(id);
      if(prior.revision!==expectedRevision||check.registrationRevision!==expectedRevision)throw new AgentRegistrationError('registration_changed');
      if(!prior.enabled)throw new AgentRegistrationError('agent_disabled');
      return this.#save({...prior,sandboxCheck:check},'sandbox_checked');
    });
  }
  requireUsable(id: string, revision: number, taskId: string): AgentRegistration {
    const value = this.get(id);
    if (!value.enabled) throw new AgentRegistrationError('agent_disabled');
    if (value.revision !== revision) throw new AgentRegistrationError('registration_changed');
    if (value.probe.status !== 'entry_checked') throw new AgentRegistrationError('agent_unavailable');
    const task = this.#workspaces.requireEnabledTask(taskId);
    if (!value.workspaceIds.includes(task.workspaceId)) throw new AgentRegistrationError('agent_workspace_denied');
    return value;
  }
  list(after: string | null, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new AgentRegistrationError('invalid_limit');
    const rows = this.#db.prepare('SELECT record FROM agent_registrations WHERE registration_id>? ORDER BY registration_id LIMIT ?').all(after ?? '', limit + 1);
    const items = rows.slice(0, limit).map(row => {
      const value: AgentRegistration = currentRegistration(JSON.parse(String(row.record)));
      const { resolvedFile: _file, fingerprint: _fingerprint, ...probe } = value.probe;
      return { registrationId: value.registrationId, agentKind: value.agentKind, workspaceIds: value.workspaceIds, enabled: value.enabled, revision: value.revision, probe, ...(value.removal?{removal:value.removal}:{}), ...(value.sandboxCheck?{sandboxCheck:value.sandboxCheck}:{}),...(value.runtimeReadRoots?{runtimeRead:runtimeReadSummary(value.runtimeReadRoots)}:{}) };
    });
    return { items, nextAfterRegistrationId: rows.length > limit ? items.at(-1)!.registrationId : null };
  }
  start(commandId: string): AgentStartBinding | null {
    const row = this.#db.prepare('SELECT record FROM agent_starts WHERE command_id=?').get(commandId);
    return row ? JSON.parse(String(row.record)) : null;
  }
  /** Caller holds the encompassing start admission transaction, including rejected receipts. */
  bind(commandId: string, binding: AgentStartBinding): void {
    this.#db.prepare('INSERT INTO agent_starts(command_id,registration_id,record) VALUES(?,?,?)').run(commandId, binding.registrationId, JSON.stringify(binding));
  }
}
