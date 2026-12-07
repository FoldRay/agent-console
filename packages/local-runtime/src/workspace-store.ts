import type { DatabaseSync } from 'node:sqlite';
export class WorkspaceError extends Error {}
export type WorkspaceGrant = { workspaceId:string;repository:string;identity:string;enabled:boolean } & ({kind?:'git';commonDirectory:string}|{kind:'directory';commonDirectory:null});
export interface TaskWorkspace {
  kind?:'git'|'directory';snapshotId?:string;
  taskId: string; workspaceId: string; sourceRef: string; baseCommit: string | null; directory: string;
  phase: 'planned' | 'creating' | 'ready' | 'needs_attention'; diagnostic: string | null; gitDirectory: string | null;
}
export const workspaceSchema = `
CREATE TABLE IF NOT EXISTS workspace_grants(workspace_id TEXT PRIMARY KEY,repository TEXT NOT NULL UNIQUE,record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_workspaces(task_id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspace_grants(workspace_id),record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspace_starts(command_id TEXT PRIMARY KEY REFERENCES start_commands(command_id),task_id TEXT NOT NULL UNIQUE REFERENCES task_workspaces(task_id));
CREATE TABLE IF NOT EXISTS workspace_audit(seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,record TEXT NOT NULL);
`;
/** Shares the daemon connection so execution admission and Task binding commit together. */
export class WorkspaceStore {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) { this.#db = db; }
  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  #audit(kind: string, record: unknown): void {
    this.#db.prepare('INSERT INTO workspace_audit(kind,record) VALUES(?,?)').run(kind, JSON.stringify({ at: new Date().toISOString(), value: record }));
  }
  enabledWorkspaces(): Pick<WorkspaceGrant, 'workspaceId' | 'repository'>[] {
    const rows = this.#db.prepare(`SELECT workspace_id, repository FROM workspace_grants
      WHERE json_extract(record, '$.enabled') = 1 ORDER BY workspace_id LIMIT 65`).all();
    if (rows.length > 64) throw new WorkspaceError('control_limit');
    return rows.map(row => ({ workspaceId: String(row.workspace_id), repository: String(row.repository) }));
  }
  grant(id: string): WorkspaceGrant {
    const row = this.#db.prepare('SELECT record FROM workspace_grants WHERE workspace_id=?').get(id);
    if (!row) throw new WorkspaceError('workspace_not_registered');
    return JSON.parse(String(row.record));
  }
  register(value: WorkspaceGrant): WorkspaceGrant {
    return this.#tx(() => {
      const row = this.#db.prepare('SELECT record FROM workspace_grants WHERE workspace_id=? OR repository=?').get(value.workspaceId, value.repository);
      if (row) {
        const prior: WorkspaceGrant = JSON.parse(String(row.record));
        if (prior.workspaceId !== value.workspaceId || prior.repository !== value.repository || prior.commonDirectory !== value.commonDirectory || prior.identity !== value.identity || (prior.kind??'git') !== (value.kind??'git')) throw new WorkspaceError('workspace_registration_conflict');
        return prior;
      }
      this.#db.prepare('INSERT INTO workspace_grants(workspace_id,repository,record) VALUES(?,?,?)').run(value.workspaceId, value.repository, JSON.stringify(value));
      this.#audit('registered', value); return value;
    });
  }
  disable(id: string): WorkspaceGrant {
    return this.#tx(() => {
      const grant = this.grant(id); if (!grant.enabled) return grant;
      grant.enabled = false;
      this.#db.prepare('UPDATE workspace_grants SET record=? WHERE workspace_id=?').run(JSON.stringify(grant), id);
      this.#audit('disabled', grant); return grant;
    });
  }
  task(id: string): TaskWorkspace | null {
    const row = this.#db.prepare('SELECT record FROM task_workspaces WHERE task_id=?').get(id);
    return row ? JSON.parse(String(row.record)) : null;
  }
  plan(value: TaskWorkspace): TaskWorkspace {
    return this.#tx(() => {
      if (!this.grant(value.workspaceId).enabled) throw new WorkspaceError('workspace_disabled');
      const old = this.task(value.taskId);
      if (old) {
        if (old.workspaceId !== value.workspaceId || old.sourceRef !== value.sourceRef) throw new WorkspaceError('task_workspace_conflict');
        return old;
      }
      this.#db.prepare('INSERT INTO task_workspaces(task_id,workspace_id,record) VALUES(?,?,?)').run(value.taskId, value.workspaceId, JSON.stringify(value));
      this.#audit('planned', value); return value;
    });
  }
  transition(taskId: string, phase: TaskWorkspace['phase'], diagnostic: string | null = null, gitDirectory?: string): TaskWorkspace {
    return this.#tx(() => {
      const old = this.task(taskId); if (!old) throw new WorkspaceError('task_workspace_not_found');
      const allowed = old.phase === phase || (old.phase === 'planned' && phase === 'creating') || (old.phase === 'creating' && phase === 'ready') || phase === 'needs_attention';
      if (!allowed) throw new WorkspaceError('workspace_transition_conflict');
      const value = { ...old, phase, diagnostic, gitDirectory: gitDirectory ?? old.gitDirectory };
      this.#db.prepare('UPDATE task_workspaces SET record=? WHERE task_id=?').run(JSON.stringify(value), taskId);
      this.#audit(phase, value); return value;
    });
  }
  admissionReason(taskId: string, priorCommandId?: string): string | null {
    const task = this.task(taskId);
    if (!task || task.phase !== 'ready') return 'task_workspace_not_ready';
    if (!this.grant(task.workspaceId).enabled) return 'workspace_disabled';
    const current=this.#db.prepare('SELECT command_id FROM workspace_starts WHERE task_id=?').get(taskId);
    if(priorCommandId!==undefined)return current?.command_id===priorCommandId?null:'recovery_predecessor_changed';
    if(current)return 'task_already_started';
    return null;
  }
  /** Called only inside DaemonStore.acceptStart's transaction. */
  bindStart(commandId: string, taskId: string, priorCommandId?: string): void {
    if(priorCommandId!==undefined){const result=this.#db.prepare('UPDATE workspace_starts SET command_id=? WHERE task_id=? AND command_id=?').run(commandId,taskId,priorCommandId);if(result.changes!==1)throw new WorkspaceError('recovery_predecessor_changed');return;}
    this.#db.prepare('INSERT INTO workspace_starts(command_id,task_id) VALUES(?,?)').run(commandId, taskId);
  }
  taskForStart(commandId: string): string | undefined {
    const row = this.#db.prepare('SELECT task_id FROM task_attempts WHERE command_id=?').get(commandId);
    return row ? String(row.task_id) : undefined;
  }
  requireEnabledTask(taskId: string): TaskWorkspace {
    const task = this.task(taskId);
    if (!task || task.phase !== 'ready') throw new WorkspaceError('task_workspace_not_ready');
    if (!this.grant(task.workspaceId).enabled) throw new WorkspaceError('workspace_disabled');
    return task;
  }
}
