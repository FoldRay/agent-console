import { DatabaseSync } from 'node:sqlite';
import { parseExecutionAuthorize, parseExecutionSelection, parseRegisteredStart, sameExecutionTarget, optionalToolProfile, effectiveToolProfile } from '@agent-console/contracts';
import type { ExecutionAuthorize, ExecutionTarget, ExecutionSelection, RegisteredStartInput, ToolProfile } from '@agent-console/contracts';
export class ExecutionGrantError extends Error {}
export interface ExecutionRoot {workspaceId:string;directory:string;identity:string;grantIdentity:string}
export interface ExecutionGrant {
  interactiveTerminal?:true;toolProfile?:ToolProfile;
  registrationId:string;agentRevision:number;workspaceIds:string[];target:ExecutionTarget;
  revision:number;enabled:boolean;diagnostic:'execution_revoked'|'execution_authorization_changed'|null;roots:ExecutionRoot[];
}
export interface ExecutionTaskBinding {selection:ExecutionSelection;target:ExecutionTarget;agentRevision:number;sourceRef:string;start:RegisteredStartInput|null;preparedRoot:{directory:string;identity:string}|null}
export function executionGrantView(grant:ExecutionGrant){
  return {...(grant.interactiveTerminal?{interactiveTerminal:true as const}:{}),...optionalToolProfile(grant),registrationId:grant.registrationId,agentRevision:grant.agentRevision,workspaceIds:grant.workspaceIds,target:grant.target,revision:grant.revision,enabled:grant.enabled,diagnostic:grant.diagnostic,scope:'local_execution_authorization' as const};
}
/** Local authorization only. A grant is not evidence of publication or scheduling readiness. */
class GrantTable {
  protected readonly db: DatabaseSync;
  private readonly table: 'execution_grants' | 'personal_terminal_grants';
  constructor(db: DatabaseSync, table: 'execution_grants' | 'personal_terminal_grants') {
    this.db = db;
    this.table = table;
  }
  protected transaction<T>(work:()=>T):T {this.db.exec('BEGIN IMMEDIATE');try{const result=work();this.db.exec('COMMIT');return result;}catch(error){this.db.exec('ROLLBACK');throw error;}}
  get(id:string):ExecutionGrant|null {const row=this.db.prepare(`SELECT record FROM ${this.table} WHERE id=?`).get(id);return row?JSON.parse(String(row.record)):null;}
  all():ExecutionGrant[]{return this.db.prepare(`SELECT record FROM ${this.table} ORDER BY id`).all().map(row=>JSON.parse(String(row.record)));}
  private save(grant:ExecutionGrant){this.db.prepare(`INSERT INTO ${this.table} VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record`).run(grant.registrationId,JSON.stringify(grant));return grant;}
  authorize(input:ExecutionAuthorize,target:ExecutionTarget,roots:ExecutionRoot[]):ExecutionGrant {
    input=parseExecutionAuthorize(input);
    return this.transaction(()=>{
      const other=this.table==='execution_grants'?'personal_terminal_grants':'execution_grants';
      if(this.db.prepare(`SELECT 1 FROM ${other} WHERE id=? AND json_extract(record, '$.enabled')=1`).get(input.registrationId))
        throw new ExecutionGrantError('terminal_scope_conflict');
      const old=this.get(input.registrationId);
      if((old?.revision??0)!==input.expectedRevision)throw new ExecutionGrantError('execution_revision_conflict');
      if(!old&&Number(this.db.prepare(`SELECT count(*) AS n FROM ${this.table}`).get()!.n)>=64)throw new ExecutionGrantError('execution_grant_limit');
      if(roots.length!==input.workspaceIds.length||roots.some((r,i)=>r.workspaceId!==input.workspaceIds[i]))throw new ExecutionGrantError('execution_workspace_denied');
      return this.save({...(input.interactiveTerminal?{interactiveTerminal:true}:{}),...optionalToolProfile(input),registrationId:input.registrationId,agentRevision:input.agentRevision,workspaceIds:input.workspaceIds,target,roots,revision:(old?.revision??0)+1,enabled:true,diagnostic:null});
    });
  }
  revoke(id:string,expectedRevision:number,diagnostic:NonNullable<ExecutionGrant['diagnostic']>='execution_revoked'):ExecutionGrant {
    return this.transaction(()=>{
      const old=this.get(id);if(!old)throw new ExecutionGrantError('execution_grant_not_found');
      if(old.revision!==expectedRevision)throw new ExecutionGrantError('execution_revision_conflict');
      // An owner may explicitly revoke during update recovery, after reconciliation
      // has already disabled the grant. Record that decision for future recovery.
      if(!old.enabled && (diagnostic!=='execution_revoked' || old.diagnostic==='execution_revoked'))return old;
      return this.save({...old,enabled:false,revision:old.revision+1,diagnostic});
    });
  }
}

/** Legacy clients and every task admission path see only execution_grants. */
export class ExecutionGrantStore extends GrantTable {
  readonly personal: GrantTable;
  constructor(path:string){
    super(new DatabaseSync(path,{timeout:5000}), 'execution_grants');
    this.personal = new GrantTable(this.db, 'personal_terminal_grants');
    try{
      const version=this.db.prepare('PRAGMA user_version').get()!.user_version;
      if(version!==0&&version!==1&&version!==2)throw new ExecutionGrantError('execution_store_incompatible');
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS execution_grants(id TEXT PRIMARY KEY,record TEXT NOT NULL); CREATE TABLE IF NOT EXISTS execution_tasks(id TEXT PRIMARY KEY,command_id TEXT UNIQUE,host_id TEXT UNIQUE,attempt_id TEXT UNIQUE,session_id TEXT UNIQUE,record TEXT NOT NULL); CREATE TABLE IF NOT EXISTS execution_attempts(task_id TEXT NOT NULL,command_id TEXT PRIMARY KEY,host_id TEXT NOT NULL UNIQUE,attempt_id TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL UNIQUE,record TEXT NOT NULL); CREATE INDEX IF NOT EXISTS execution_attempts_task ON execution_attempts(task_id);');
      if(version===0)for(const row of this.db.prepare('SELECT id,record FROM execution_tasks').all()){
        const binding=JSON.parse(String(row.record)) as ExecutionTaskBinding;if(!binding.start)continue;
        const start=parseRegisteredStart(binding.start);
        if(start.taskId!==row.id||start.registrationId!==binding.selection.registrationId||start.expectedRevision!==binding.agentRevision)throw new ExecutionGrantError('execution_scope_mismatch');
        this.insertAttempt(start);
      }
      this.db.exec('CREATE TABLE IF NOT EXISTS personal_terminal_grants(id TEXT PRIMARY KEY,record TEXT NOT NULL); PRAGMA user_version=2; COMMIT;');
    }
    catch(error){this.db.close();throw error;}
  }
  hasTasks(target:ExecutionTarget):boolean {
    return !!this.db.prepare("SELECT 1 FROM execution_tasks WHERE json_extract(record,'$.target.origin')=? AND json_extract(record,'$.target.deviceId')=? AND json_extract(record,'$.target.teamId')=? AND json_extract(record,'$.target.ownerSubject')=? LIMIT 1").get(target.origin,target.deviceId,target.teamId,target.ownerSubject);
  }
  task(id:string):ExecutionTaskBinding|null {const row=this.db.prepare('SELECT record FROM execution_tasks WHERE id=?').get(id);return row?JSON.parse(String(row.record)):null;}
  taskForCommand(id:string):ExecutionTaskBinding|null {const row=this.db.prepare('SELECT task_id,record FROM execution_attempts WHERE command_id=?').get(id);if(!row)return null;const task=this.task(String(row.task_id));return task?{...task,start:JSON.parse(String(row.record))}:null;}
  attempt(taskId:string,attemptId:string):RegisteredStartInput|null {const row=this.db.prepare('SELECT record FROM execution_attempts WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);return row?JSON.parse(String(row.record)):null;}
  attempts(taskId:string,afterAttemptId:string|null,limit:number){
    if(!Number.isSafeInteger(limit)||limit<1||limit>64)throw new ExecutionGrantError('invalid_limit');
    const cursor=afterAttemptId===null?0:this.db.prepare('SELECT rowid FROM execution_attempts WHERE task_id=? AND attempt_id=?').get(taskId,afterAttemptId)?.rowid;
    if(cursor===undefined)throw new ExecutionGrantError('invalid_cursor');
    const rows=this.db.prepare('SELECT record FROM execution_attempts WHERE task_id=? AND rowid>? ORDER BY rowid LIMIT ?').all(taskId,cursor,limit+1);
    const items=rows.slice(0,limit).map(row=>JSON.parse(String(row.record)) as RegisteredStartInput);
    return {items,nextAfterAttemptId:rows.length>limit?items.at(-1)!.command.scope.attemptId:null};
  }
  private insertAttempt(start:RegisteredStartInput){const scope=start.command.scope;this.db.prepare('INSERT INTO execution_attempts VALUES(?,?,?,?,?,?)').run(start.taskId,start.command.commandId,scope.hostInstanceId,scope.attemptId,scope.sessionBindingId,JSON.stringify(start));}
  private setStart(binding:ExecutionTaskBinding,start:RegisteredStartInput){const scope=start.command.scope,next={...binding,start};this.db.prepare('UPDATE execution_tasks SET command_id=?,host_id=?,attempt_id=?,session_id=?,record=? WHERE id=?').run(start.command.commandId,scope.hostInstanceId,scope.attemptId,scope.sessionBindingId,JSON.stringify(next),binding.selection.taskId);return next;}
  /** Caller has confirmed no local admission or a durable rejected receipt. Never removes history. */
  restorePredecessor(taskId:string,commandId:string){
    return this.transaction(()=>{const current=this.task(taskId);if(!current||current.start?.command.commandId!==commandId)return;
      if(!current.start.recovery){
        const next={...current,start:null};
        this.db.prepare('UPDATE execution_tasks SET command_id=NULL,host_id=NULL,attempt_id=NULL,session_id=NULL,record=? WHERE id=?').run(JSON.stringify(next),taskId);
        return;
      }
      const prior=this.taskForCommand(current.start.recovery.priorCommandId);
      if(!prior?.start||prior.selection.taskId!==taskId)throw new ExecutionGrantError('execution_scope_mismatch');
      this.setStart(current,prior.start);
    });
  }
  bindTask(selection:ExecutionSelection,target:ExecutionTarget,agentRevision:number,sourceRef:string):ExecutionTaskBinding {
    selection=parseExecutionSelection(selection);
    return this.transaction(()=>{
      const prior=this.task(selection.taskId);
      if(prior){if(!sameExecutionTarget(prior.target,target)||JSON.stringify(prior.selection)!==JSON.stringify(selection)||prior.agentRevision!==agentRevision||prior.sourceRef!==sourceRef)throw new ExecutionGrantError('execution_task_conflict');return prior;}
      const binding={selection,target,agentRevision,sourceRef,start:null,preparedRoot:null};
      this.db.prepare('INSERT INTO execution_tasks(id,record) VALUES(?,?)').run(selection.taskId,JSON.stringify(binding));return binding;
    });
  }
  pinWorkspace(taskId:string,directory:string,identity:string){
    return this.transaction(()=>{const prior=this.task(taskId);if(!prior)throw new ExecutionGrantError('execution_task_not_bound');
      if(prior.preparedRoot&&(prior.preparedRoot.directory!==directory||prior.preparedRoot.identity!==identity))throw new ExecutionGrantError('execution_workspace_changed');
      this.db.prepare('UPDATE execution_tasks SET record=? WHERE id=?').run(JSON.stringify({...prior,preparedRoot:{directory,identity}}),taskId);
    });
  }
  bindStart(taskId:string,value:RegisteredStartInput):ExecutionTaskBinding {
    const start=parseRegisteredStart(value);
    return this.transaction(()=>{
      const prior=this.task(taskId);if(!prior)throw new ExecutionGrantError('execution_task_not_bound');
      if(start.taskId!==taskId||start.registrationId!==prior.selection.registrationId||start.expectedRevision!==prior.agentRevision)throw new ExecutionGrantError('execution_scope_mismatch');
      if(effectiveToolProfile(start.execution.toolProfile)!==effectiveToolProfile(prior.selection.toolProfile))throw new ExecutionGrantError('execution_tool_profile_mismatch');
      const known=this.taskForCommand(start.command.commandId);
      if(known&&(known.selection.taskId!==taskId||JSON.stringify(known.start)!==JSON.stringify(start)))throw new ExecutionGrantError('execution_start_conflict');
      if(prior.start?.command.commandId===start.command.commandId)return prior;
      if(prior.start){
        if(!start.recovery||start.recovery.priorCommandId!==prior.start.command.commandId||start.recovery.priorAttemptId!==prior.start.command.scope.attemptId)throw new ExecutionGrantError('execution_start_conflict');
      }else if(start.recovery)throw new ExecutionGrantError('execution_start_conflict');
      const scope=start.command.scope;
      if(!known){
        if(this.db.prepare('SELECT 1 FROM execution_attempts WHERE command_id=? OR host_id=? OR attempt_id=? OR session_id=?').get(start.command.commandId,scope.hostInstanceId,scope.attemptId,scope.sessionBindingId))throw new ExecutionGrantError('execution_start_conflict');
        this.insertAttempt(start);
      }
      return this.setStart(prior,start);
    });
  }
  close(){this.db.close();}
}
