import {ExecutionHistoryStore,checkHistoryDirectory,requireExitedSource,historyDigest} from './execution-history.ts';
import {existsSync} from 'node:fs';
import {parseExecutionHistoryRelease} from '@agent-console/contracts';
import {ExecutionEvidenceCopy} from './execution-evidence-copy.ts';
import {SourceGaps} from './source-gaps.ts';
import {SourceRechecks} from './source-rechecks.ts';
import {parseObservationLoss} from '@agent-console/contracts';
import type {ObservationLoss} from '@agent-console/contracts';
import {effectiveToolProfile} from '@agent-console/contracts';
import type { ServiceState } from './service-state.ts';
import { DatabaseSync } from 'node:sqlite';
import { AgentStore, agentSchema } from './agent-store.ts';
import type { AgentStartBinding } from './agent-store.ts';
import { WorkspaceStore, workspaceSchema } from './workspace-store.ts';
import { join, isAbsolute, dirname } from 'node:path';
import { parseHostScope, sameHostScope, parseLocalStartCommand, parseArtifactCollection, parseArtifactOutputs, parseHostSeal, parseObservationWindow, parseObservationReceipt, sequenceRanges } from '@agent-console/contracts';
import type { HostScope, HostSeal, ObservationReceipt, LocalStartCommand, RegisteredStartInput, ArtifactCollection } from '@agent-console/contracts';
import type { HostEvent } from './host-journal.ts';
import {reconcileSourceRepair, finishSourceRepair} from './source-collection.ts';
import type {SourceCollection, SourceRepair} from './source-collection.ts';
import {randomUUID} from 'node:crypto';
import {parseObservationStopReceipt} from '@agent-console/contracts';
import type {ObservationStopReceipt} from '@agent-console/contracts';
interface ObservationStopRequest {
  stopId:string;scope:HostScope;reason:'observation_failure';requestedAt:string;
  attempts:number;nextAttemptAt:number;receipt:ObservationStopReceipt|null;
}
export interface HostRegistration { scope: HostScope; stateDirectory: string }
export type CollectionStatus = 'registered' | 'attached' | 'execution_unknown' | 'exit_recorded' | 'needs_attention';
export interface RegisteredHost extends HostRegistration { cursor: number; status: CollectionStatus; diagnostic: string | null }
export class DaemonStoreError extends Error {}
export interface StartReceipt {
  commandId: string; scope: HostScope;
  status: 'accepted' | 'launching' | 'running' | 'launch_unknown' | 'exit_recorded' | 'rejected';
  reason: string | null; receivedAt: string; updatedAt: string;
}
export interface TaskCancellation {
  taskId: string; cancellationId: string; status: 'pending' | 'acknowledged' | 'stopped';
  attempts: number; nextAttemptAt: number; diagnostic: string | null; requestedAt: string; updatedAt: string;
}

/** A dedicated SQLite file lock is released by the OS after a process crash. No PID-based lock deletion. */
export function acquireDaemonLock(directory: string): () => void {
  const db = new DatabaseSync(join(directory, 'daemon-lock.sqlite'), { timeout: 0 });
  try { db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;'); }
  catch { db.close(); throw new DaemonStoreError('daemon_already_running_or_lock_unavailable'); }
  return () => { try { db.exec('ROLLBACK'); } finally { db.close(); } };
}
function registration(value: HostRegistration): HostRegistration {
  if (typeof value.stateDirectory !== 'string' || !isAbsolute(value.stateDirectory)) throw new DaemonStoreError('invalid_registration');
  return { scope: parseHostScope(value.scope), stateDirectory: value.stateDirectory };
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, canonical(v)]));
  return value;
}
/** Local state only. Start commands are trusted local inputs, never platform authorization. */
export class DaemonStore {
  #db: DatabaseSync;
  #service: ServiceState | undefined;
  readonly workspaces: WorkspaceStore;
  readonly agents: AgentStore;
  readonly sourceRechecks: SourceRechecks;
  readonly executionEvidence:ExecutionEvidenceCopy;
  readonly history:ExecutionHistoryStore;
  readonly sourceGaps:SourceGaps;
  constructor(path: string, service?: ServiceState) {
    this.#service = service;
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    try {
      const version = this.#db.prepare('PRAGMA user_version').get()!.user_version;
      if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8) throw new DaemonStoreError('unsupported_daemon_store');
      this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS hosts(host_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
          directory TEXT NOT NULL UNIQUE, cursor INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'registered', diagnostic TEXT);
        CREATE TABLE IF NOT EXISTS received_events(receipt_seq INTEGER PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(host_id),
          host_seq INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(host_id,host_seq));
        CREATE TABLE IF NOT EXISTS host_platform_receipts(host_id TEXT NOT NULL REFERENCES hosts(host_id),seq INTEGER NOT NULL,PRIMARY KEY(host_id,seq));
        CREATE TABLE IF NOT EXISTS host_event_frontiers(host_id TEXT PRIMARY KEY REFERENCES hosts(host_id),source_through_seq INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS host_source_collection(host_id TEXT PRIMARY KEY REFERENCES hosts(host_id),record TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS host_observation_losses(host_id TEXT PRIMARY KEY REFERENCES hosts(host_id),record TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS host_observation_stops(host_id TEXT PRIMARY KEY REFERENCES hosts(host_id),record TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS host_seals(host_id TEXT PRIMARY KEY REFERENCES hosts(host_id),record TEXT NOT NULL,received_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS start_commands(command_id TEXT PRIMARY KEY, payload TEXT NOT NULL, receipt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS start_intents(command_id TEXT PRIMARY KEY REFERENCES start_commands(command_id),
          host_id TEXT NOT NULL UNIQUE REFERENCES hosts(host_id), plan TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS task_cancellations(task_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS task_cancel_requests(task_id TEXT PRIMARY KEY, record TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS start_journal(seq INTEGER PRIMARY KEY, command_id TEXT NOT NULL REFERENCES start_commands(command_id), receipt TEXT NOT NULL);
        ${workspaceSchema}
        ${agentSchema}
        CREATE TABLE IF NOT EXISTS task_attempts(command_id TEXT PRIMARY KEY REFERENCES start_commands(command_id),task_id TEXT NOT NULL REFERENCES task_workspaces(task_id),attempt_id TEXT NOT NULL UNIQUE,prior_command_id TEXT REFERENCES start_commands(command_id),preserved_collection_id TEXT);
        ${Number(version) >= 5 ? '' : `INSERT INTO task_attempts(command_id,task_id,attempt_id)
          SELECT w.command_id,w.task_id,json_extract(c.receipt,'$.scope.attemptId') FROM workspace_starts w JOIN start_commands c USING(command_id);`}
        PRAGMA user_version=8; COMMIT;`);
    } catch (error) { this.#db.close(); throw error; }
    this.workspaces = new WorkspaceStore(this.#db);
    this.agents = new AgentStore(this.#db, this.workspaces);
    this.history=new ExecutionHistoryStore(this.#db);
    this.executionEvidence=new ExecutionEvidenceCopy(this.#db,this.history);
    this.sourceGaps=new SourceGaps(this.#db);
    this.sourceRechecks=new SourceRechecks(this.#db,(hostId)=>this.sourceGaps.reconcile(hostId));
  }
  close(): void { this.#db.close(); }
  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  registerAll(values: HostRegistration[]): void {
    this.#tx(() => {
      for (const value of values) {
        const r = registration(value); const existing = this.#db.prepare('SELECT scope,directory FROM hosts WHERE host_id=? OR attempt_id=? OR directory=?').all(r.scope.hostInstanceId, r.scope.attemptId, r.stateDirectory);
        if (existing.length) {
          if (existing.length !== 1 || String(existing[0]!.directory) !== r.stateDirectory || !sameHostScope(parseHostScope(JSON.parse(String(existing[0]!.scope))), r.scope)) throw new DaemonStoreError('registration_conflict');
          continue;
        }
        this.#db.prepare('INSERT INTO hosts(host_id,attempt_id,scope,directory) VALUES(?,?,?,?)').run(r.scope.hostInstanceId, r.scope.attemptId, JSON.stringify(r.scope), r.stateDirectory);
      }
    });
  }
  hosts(): RegisteredHost[] {
    return this.#db.prepare('SELECT scope,directory,cursor,status,diagnostic FROM hosts ORDER BY host_id').all().map(row => ({
      scope: parseHostScope(JSON.parse(String(row.scope))), stateDirectory: String(row.directory), cursor: Number(row.cursor),
      status: row.status as CollectionStatus, diagnostic: row.diagnostic === null ? null : String(row.diagnostic),
    }));
  }
  setStatus(hostId: string, status: CollectionStatus, diagnostic: string | null = null): void {
    this.#db.prepare('UPDATE hosts SET status=?,diagnostic=? WHERE host_id=?').run(status, diagnostic, hostId);
  }
  observationStop(hostId:string):ObservationStopRequest|null {
    const row=this.#db.prepare('SELECT record FROM host_observation_stops WHERE host_id=?').get(hostId);
    return row?JSON.parse(String(row.record)):null;
  }
  executionStopped(hostId:string):boolean {
    const host=this.#db.prepare('SELECT status FROM hosts WHERE host_id=?').get(hostId);
    if(!host)throw new DaemonStoreError('unknown_host');
    return !!this.history.get(hostId)||this.executionEvidence.stopped(hostId)||host.status==='exit_recorded'||this.hostSeal(hostId)?.protocolVersion===2||!!this.observationStop(hostId)?.receipt?.stoppedAt;
  }
  #saveObservationStop(hostId:string,record:ObservationStopRequest):void {
    this.#db.prepare('INSERT INTO host_observation_stops VALUES(?,?) ON CONFLICT(host_id) DO UPDATE SET record=excluded.record').run(hostId,JSON.stringify(record));
    this.sourceGaps.reconcile(hostId);
  }
  ensureObservationStop(hostId:string,now=Date.now()):ObservationStopRequest|null {
    return this.#tx(()=>{
      const old=this.observationStop(hostId);if(old)return old;
      if(this.executionStopped(hostId)||this.sourceCollection(hostId).repair?.phase!=='exhausted')return null;
      const record:ObservationStopRequest={stopId:randomUUID(),scope:this.observationReceipt(hostId).scope,reason:'observation_failure',requestedAt:this.#time(now),attempts:0,nextAttemptAt:now,receipt:null};
      this.#saveObservationStop(hostId,record);return record;
    });
  }
  claimObservationStop(hostId:string,now=Date.now()):ObservationStopRequest|null {
    return this.#tx(()=>{
      const record=this.observationStop(hostId);
      if(!record||record.receipt||record.attempts>=6||now<record.nextAttemptAt)return null;
      record.nextAttemptAt=now+Math.min(30000,1000*2**record.attempts);record.attempts++;
      this.#saveObservationStop(hostId,record);return record;
    });
  }
  receiveObservationStop(hostId:string,value:unknown):void {
    const receipt=parseObservationStopReceipt(value);
    this.#tx(()=>{
      const record=this.observationStop(hostId);
      if(!record||record.stopId!==receipt.stopId||!sameHostScope(record.scope,receipt.scope))throw new DaemonStoreError('observation_stop_conflict');
      const old=record.receipt;
      if(old&&(old.acceptedAt!==receipt.acceptedAt||old.stoppedAt&&receipt.stoppedAt&&old.stoppedAt!==receipt.stoppedAt))throw new DaemonStoreError('observation_stop_conflict');
      if(old?.stoppedAt)return;
      record.receipt=receipt;this.#saveObservationStop(hostId,record);
    });
  }
  observationLoss(hostId:string):ObservationLoss|null {
    const row=this.#db.prepare('SELECT record FROM host_observation_losses WHERE host_id=?').get(hostId);
    return row?parseObservationLoss(JSON.parse(String(row.record))):null;
  }
  receiveObservationLoss(hostId:string,value:unknown):void {
    const loss=parseObservationLoss(value);
    this.#tx(()=>{
      const host=this.#db.prepare('SELECT scope FROM hosts WHERE host_id=?').get(hostId);
      if(!host||!sameHostScope(parseHostScope(JSON.parse(String(host.scope))),loss.scope))throw new DaemonStoreError('event_scope_mismatch');
      const seal=this.hostSeal(hostId);if(seal?.protocolVersion===2&&JSON.stringify(seal.loss)!==JSON.stringify(loss))throw new DaemonStoreError('observation_loss_conflict');
      const old=this.observationLoss(hostId);if(old&&JSON.stringify(old)!==JSON.stringify(loss))throw new DaemonStoreError('observation_loss_conflict');
      if(!old)this.#db.prepare('INSERT INTO host_observation_losses VALUES(?,?)').run(hostId,JSON.stringify(loss));
      this.sourceGaps.reconcile(hostId);
    });
  }
  hostSeal(hostId:string):HostSeal|null {
    const row=this.#db.prepare('SELECT record FROM host_seals WHERE host_id=?').get(hostId);
    return row?parseHostSeal(JSON.parse(String(row.record))):null;
  }
  acceptSeal(hostId:string,value:unknown):HostSeal {
    const seal=parseHostSeal(value);
    return this.#tx(()=>{
      const host=this.#db.prepare('SELECT scope,cursor FROM hosts WHERE host_id=?').get(hostId);
      if(!host||!sameHostScope(parseHostScope(JSON.parse(String(host.scope))),seal.scope))throw new DaemonStoreError('event_scope_mismatch');
      const old=this.hostSeal(hostId);
      if(old&&JSON.stringify(old)!==JSON.stringify(seal))throw new DaemonStoreError('seal_conflict');
      if(this.history.get(hostId)){if(!old)throw new DaemonStoreError('seal_conflict');return old;}
      if(seal.protocolVersion===2){
        const loss=this.observationLoss(hostId);
        if(loss&&JSON.stringify(loss)!==JSON.stringify(seal.loss))throw new DaemonStoreError('observation_loss_conflict');
        for(const [seq,type] of [[1,'host.started'],[seal.exitSeq,'host.failed']] as const){
          const row=this.#db.prepare('SELECT payload FROM received_events WHERE host_id=? AND host_seq=?').get(hostId,seq);
          if(row){const event=JSON.parse(String(row.payload));if(event.type!==type||seq===1&&!sameHostScope(event,seal.scope))throw new DaemonStoreError('seal_conflict');}
        }
        const beyond=this.#db.prepare('SELECT 1 FROM received_events WHERE host_id=? AND host_seq>?').get(hostId,seal.finalSeq);if(beyond)throw new DaemonStoreError('seal_conflict');
        if(seal.loss&&!loss)this.#db.prepare('INSERT INTO host_observation_losses VALUES(?,?)').run(hostId,JSON.stringify(seal.loss));
        this.sourceGaps.reconcile(hostId);
        if(!old)this.#db.prepare('INSERT INTO host_seals VALUES(?,?,?)').run(hostId,JSON.stringify(seal),new Date().toISOString());
        const complete=Number(host.cursor)===seal.finalSeq;
        this.setStatus(hostId,complete?'exit_recorded':'needs_attention',complete?null:'observation_gap');return seal;
      }
      if(Number(host.cursor)!==seal.finalSeq)throw new DaemonStoreError('observation_gap');
      const stats=this.#db.prepare('SELECT count(*) n,min(host_seq) first,max(host_seq) last FROM received_events WHERE host_id=?').get(hostId)!;
      if(stats.n!==seal.finalSeq||stats.first!==1||stats.last!==seal.finalSeq)throw new DaemonStoreError('observation_gap');
      const event=(seq:number)=>JSON.parse(String(this.#db.prepare('SELECT payload FROM received_events WHERE host_id=? AND host_seq=?').get(hostId,seq)!.payload));
      const first=event(1),exit=event(seal.exitSeq);
      if(first.type!=='host.started'||!sameHostScope(first,seal.scope)||exit.type!=='native.exited')throw new DaemonStoreError('seal_conflict');
      if(!old)this.#db.prepare('INSERT INTO host_seals VALUES(?,?,?)').run(hostId,JSON.stringify(seal),new Date().toISOString());
      this.setStatus(hostId,'exit_recorded');
      return seal;
    });
  }
  #saveReceipt(receipt: StartReceipt): StartReceipt {
    const payload = JSON.stringify(receipt);
    this.#db.prepare('UPDATE start_commands SET receipt=? WHERE command_id=?').run(payload, receipt.commandId);
    this.#db.prepare('INSERT INTO start_journal(command_id,receipt) VALUES(?,?)').run(receipt.commandId, payload);
    return receipt;
  }
  #time(now: number): string {
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime())) throw new DaemonStoreError('invalid_clock');
    return new Date(now).toISOString();
  }
  startReceipts(): StartReceipt[] { return this.#db.prepare('SELECT receipt FROM start_commands ORDER BY rowid').all().map(r => JSON.parse(String(r.receipt))); }
  startReceipt(commandId: string): StartReceipt | null {
    const row = this.#db.prepare('SELECT receipt FROM start_commands WHERE command_id=?').get(commandId);
    return row ? JSON.parse(String(row.receipt)) : null;
  }
  cancelPending(taskId: string): boolean {
    return this.#tx(() => this.#cancelPending(taskId));
  }
  #cancelPending(taskId: string): boolean {
      const row = this.#db.prepare('SELECT command_id FROM workspace_starts WHERE task_id=?').get(taskId);
      if (!this.workspaces.task(taskId)) throw new DaemonStoreError('task_not_found');
      this.#db.prepare('INSERT OR IGNORE INTO task_cancellations VALUES(?)').run(taskId);
      if (!row) return true;
      const receipt = this.startReceipt(String(row.command_id))!;
      if (receipt.status !== 'accepted') return false;
      this.#saveReceipt({ ...receipt, status: 'rejected', reason: 'cancelled_before_launch', updatedAt: new Date().toISOString() });
      this.setStatus(receipt.scope.hostInstanceId, 'exit_recorded');
      return true;
  }
  cancellation(taskId: string): TaskCancellation | null {
    const row = this.#db.prepare('SELECT record FROM task_cancel_requests WHERE task_id=?').get(taskId);
    return row ? JSON.parse(String(row.record)) : null;
  }
  #saveCancellation(value: TaskCancellation): TaskCancellation {
    this.#db.prepare('INSERT INTO task_cancel_requests VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET record=excluded.record').run(value.taskId, JSON.stringify(value));
    return value;
  }
  requestTaskCancellation(taskId: string, cancellationId: string): TaskCancellation {
    return this.#tx(() => {
      const prior = this.cancellation(taskId);
      if (prior) return prior;
      const stopped = this.#cancelPending(taskId) || !!this.inspectTask(taskId).host?.executionStopped;
      const at = new Date().toISOString();
      return this.#saveCancellation({ taskId, cancellationId, status: stopped ? 'stopped' : 'pending', attempts: 0, nextAttemptAt: 0, diagnostic: null, requestedAt: at, updatedAt: at });
    });
  }
  claimTaskCancellation(hostId: string, now = Date.now()): TaskCancellation | null {
    return this.#tx(() => {
      const record = this.hostCancellation(hostId);
      if (!record || record.status !== 'pending' || record.nextAttemptAt > now) return null;
      return this.#saveCancellation({ ...record, attempts: record.attempts + 1, nextAttemptAt: now + Math.min(30000, 1000 * 2 ** Math.min(record.attempts, 5)), updatedAt: this.#time(now) });
    });
  }
  hostCancellation(hostId: string): TaskCancellation | null {
    const row = this.#db.prepare('SELECT w.task_id FROM workspace_starts w JOIN start_intents i USING(command_id) WHERE i.host_id=?').get(hostId);
    return row ? this.cancellation(String(row.task_id)) : null;
  }
  cancellationDelivered(taskId: string, accepted: boolean, now = Date.now()): void {
    this.#tx(() => {
      const r = this.cancellation(taskId); if (!r || r.status !== 'pending') return;
      this.#saveCancellation({ ...r, status: accepted ? 'acknowledged' : 'pending', nextAttemptAt: accepted ? 0 : r.nextAttemptAt, diagnostic: accepted ? null : 'cancellation_delivery_unconfirmed', updatedAt: this.#time(now) });
    });
  }
  reconcileTaskCancellations(now = Date.now()): void {
    this.#db.prepare(`UPDATE task_cancel_requests SET record=json_set(record,'$.status','stopped','$.diagnostic',NULL,'$.nextAttemptAt',0,'$.updatedAt',?)
      WHERE json_extract(record,'$.status')!='stopped' AND (NOT EXISTS(SELECT 1 FROM workspace_starts w WHERE w.task_id=task_cancel_requests.task_id) OR task_id IN
      (SELECT w.task_id FROM workspace_starts w JOIN start_intents i USING(command_id) JOIN hosts h ON h.host_id=i.host_id WHERE h.status='exit_recorded' OR EXISTS(SELECT 1 FROM host_observation_stops s WHERE s.host_id=h.host_id AND json_extract(s.record,'$.receipt.stoppedAt') IS NOT NULL)))`).run(this.#time(now));
  }
  inspectTask(taskId: string, attemptId?: string) {
    const task = this.workspaces.task(taskId);
    if (!task) throw new DaemonStoreError('task_not_found');
    const row = attemptId===undefined?this.#db.prepare('SELECT command_id FROM workspace_starts WHERE task_id=?').get(taskId):this.#db.prepare('SELECT command_id FROM task_attempts WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    if(attemptId!==undefined&&!row)throw new DaemonStoreError('scope_mismatch');
    const start = row ? this.startReceipt(String(row.command_id)) : null;
    const hostRow = start ? this.#db.prepare('SELECT scope,cursor,status,diagnostic FROM hosts WHERE host_id=?').get(start.scope.hostInstanceId) : undefined;
    const host = hostRow ? { scope: parseHostScope(JSON.parse(String(hostRow.scope))), cursor: Number(hostRow.cursor),
      status: hostRow.status as CollectionStatus,history:this.history.summary(start!.scope.hostInstanceId),executionStopped:this.executionStopped(start!.scope.hostInstanceId), diagnostic: hostRow.diagnostic === null ? null : String(hostRow.diagnostic), executionEvidenceProtocol:1,executionEvidence:this.executionEvidence.snapshot(start!.scope.hostInstanceId),observationGapProtocol:1,observationGapLastSeq:this.sourceGaps.last(start!.scope.hostInstanceId),eventWindowProtocol:1,seal:this.hostSeal(start!.scope.hostInstanceId),observationStop:this.observationStop(start!.scope.hostInstanceId),sourceCollection:this.sourceCollection(start!.scope.hostInstanceId),observationLoss:this.observationLoss(start!.scope.hostInstanceId) } : null;
    if (host && start && !sameHostScope(host.scope, start.scope)) throw new DaemonStoreError('scope_mismatch');
    return { task, start, host, cancellation: this.cancellation(taskId) };
  }
  taskPage(input: { workspaceId: string | null; registrationId: string | null; afterTaskId: string | null; limit: number }) {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 64) throw new DaemonStoreError('invalid_limit');
    const rows = this.#db.prepare(`SELECT t.task_id,a.registration_id FROM task_workspaces t
      LEFT JOIN workspace_starts w ON w.task_id=t.task_id LEFT JOIN agent_starts a ON a.command_id=w.command_id
      WHERE t.task_id>? AND (? IS NULL OR t.workspace_id=?) AND (? IS NULL OR a.registration_id=?) ORDER BY t.task_id LIMIT ?`)
      .all(input.afterTaskId ?? '', input.workspaceId, input.workspaceId, input.registrationId, input.registrationId, input.limit + 1);
    const items = rows.slice(0, input.limit).map(row => {
      const { task, start, host, cancellation } = this.inspectTask(String(row.task_id));
      return { taskId: task.taskId, workspaceId: task.workspaceId, registrationId: row.registration_id === null ? null : String(row.registration_id), workspacePhase: task.phase,
        start: start ? { commandId: start.commandId, attemptId: start.scope.attemptId, status: start.status, reason: start.reason } : null,
        host: host ? { status: host.status, cursor: host.cursor, diagnostic: host.diagnostic } : null, cancellation };
    });
    return { items, nextAfterTaskId: rows.length > input.limit ? items.at(-1)!.taskId : null, stateSource: 'local_daemon' as const, observedAt: new Date().toISOString() };
  }
  taskEvents(taskId: string, attemptId: string | null, afterSeq: number, limit: number) {
    const { start } = this.inspectTask(taskId,attemptId??undefined);
    if (!start) throw new DaemonStoreError('task_not_started');
    if (attemptId !== null && start.scope.attemptId !== attemptId) throw new DaemonStoreError('scope_mismatch');
    return { taskId, scope: start.scope, ...this.collectedEvents(start.scope, afterSeq, limit),seal:this.hostSeal(start.scope.hostInstanceId) };
  }
  taskWindow(taskId:string,attemptId:string,limit:number){
    if(!Number.isSafeInteger(limit)||limit<1||limit>64)throw new DaemonStoreError('invalid_limit');
    const {start}=this.inspectTask(taskId,attemptId);
    if(!start||start.scope.attemptId!==attemptId)throw new DaemonStoreError('scope_mismatch');
    const scope=start.scope,local=this.observationReceipt(scope.hostInstanceId),lastSeq=local.sourceThroughSeq;
    const events:HostEvent[]=[];let bytes=0,nextSeq=0,truncated=false;
    for(const row of this.#db.prepare(`SELECT e.host_seq,e.payload FROM received_events e
      WHERE e.host_id=? AND NOT EXISTS(SELECT 1 FROM host_platform_receipts a WHERE a.host_id=e.host_id AND a.seq=e.host_seq)
      ORDER BY e.host_seq`).iterate(scope.hostInstanceId)){
      const payload=String(row.payload),size=Buffer.byteLength(payload);
      if(events.length===limit||(events.length>0&&bytes+size>1024*1024)){truncated=true;break;}
      if(size>1024*1024+64)throw new DaemonStoreError('event_limit');
      nextSeq=Number(row.host_seq);events.push(JSON.parse(payload));bytes+=size;
    }
    if(!truncated){
      const collection=this.#db.prepare('SELECT record FROM host_source_collection WHERE host_id=?').get(scope.hostInstanceId);
      nextSeq=Math.max(nextSeq,collection?this.sourceCollection(scope.hostInstanceId).scannedThroughSeq:lastSeq);
    }
    return {taskId,scope,window:{protocolVersion:1,scope,afterSeq:0,nextSeq,lastSeq,events},seal:this.hostSeal(scope.hostInstanceId)};
  }
  taskEvidence(taskId:string,attemptId:string,kind:'control'|'approval',afterSeq:number,limit:number){
    const {host}=this.inspectTask(taskId,attemptId);if(!host)throw new DaemonStoreError('unknown_host');const snapshot=this.executionEvidence.snapshot(host.scope.hostInstanceId);
    return {snapshot,kind,page:snapshot.manifest?this.executionEvidence.page(host.scope.hostInstanceId,kind,afterSeq,limit):null};
  }
  acknowledgeTaskEvidence(taskId:string,attemptId:string,value:unknown){const {host}=this.inspectTask(taskId,attemptId);if(!host)throw new DaemonStoreError('unknown_host');return this.executionEvidence.acknowledge(host.scope.hostInstanceId,value);}
  taskGapReports(taskId:string,attemptId:string,afterSeq:number,limit:number){
    const {start}=this.inspectTask(taskId,attemptId);if(!start)throw new DaemonStoreError('task_not_started');
    return this.sourceGaps.page(start.scope.hostInstanceId,afterSeq,limit);
  }
  acknowledgeTaskGaps(taskId:string,attemptId:string,receipt:unknown){
    const {start}=this.inspectTask(taskId,attemptId);if(!start)throw new DaemonStoreError('task_not_started');
    return this.sourceGaps.acknowledge(start.scope.hostInstanceId,receipt);
  }
  requestSourceRecheck(taskId:string,attemptId:string,requestId:string){
    const {start,host}=this.inspectTask(taskId,attemptId);
    if(!start||!host||start.scope.attemptId!==attemptId||this.isUnclaimed(start.scope.hostInstanceId))throw new DaemonStoreError('recheck_source_unavailable');
    this.history.assertReadable(start.scope.hostInstanceId);
    return this.sourceRechecks.request(start.scope,requestId);
  }
  acknowledgeTaskWindow(taskId:string,attemptId:string,value:unknown){
    const receipt=parseObservationReceipt(value);
    return this.#tx(()=>{
      const {start}=this.inspectTask(taskId,attemptId);
      if(!start||!sameHostScope(start.scope,receipt.scope)||start.scope.attemptId!==attemptId)throw new DaemonStoreError('event_scope_mismatch');
      const hostId=start.scope.hostInstanceId,local=this.observationReceipt(hostId);
      if(receipt.sourceThroughSeq>local.sourceThroughSeq)throw new DaemonStoreError('invalid_observation_receipt');
      const ranges=[...(receipt.receivedThroughSeq>0?[[1,receipt.receivedThroughSeq]]:[]),...receipt.receivedRanges];
      for(const [from,to] of ranges){
        const count=this.#db.prepare('SELECT count(*) n FROM received_events WHERE host_id=? AND host_seq BETWEEN ? AND ?').get(hostId,from!,to!);
        if(count?.n!==to!-from!+1)throw new DaemonStoreError('invalid_observation_receipt');
        this.#db.prepare('INSERT OR IGNORE INTO host_platform_receipts SELECT host_id,host_seq FROM received_events WHERE host_id=? AND host_seq BETWEEN ? AND ?').run(hostId,from!,to!);
      }
      return {accepted:true,scope:start.scope};
    });
  }
  hostPage(afterHostId: string | null, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new DaemonStoreError('invalid_limit');
    const rows = this.#db.prepare('SELECT host_id,scope,cursor,status,diagnostic FROM hosts WHERE host_id>? ORDER BY host_id LIMIT ?').all(afterHostId ?? '', limit + 1);
    const items = rows.slice(0, limit).map(row => ({ scope: parseHostScope(JSON.parse(String(row.scope))),
      cursor: Number(row.cursor), status: row.status as CollectionStatus, diagnostic: row.diagnostic === null ? null : String(row.diagnostic) }));
    return { items, nextAfterHostId: rows.length > limit ? items.at(-1)!.scope.hostInstanceId : null };
  }
  collectedEvents(scopeValue: HostScope, afterSeq: number, limit: number) {
    const scope = parseHostScope(scopeValue);
    const host = this.#db.prepare('SELECT scope,cursor FROM hosts WHERE host_id=?').get(scope.hostInstanceId);
    if (!host) throw new DaemonStoreError('unknown_host');
    if (!sameHostScope(parseHostScope(JSON.parse(String(host.scope))), scope)) throw new DaemonStoreError('scope_mismatch');
    this.history.assertReadable(scope.hostInstanceId);
    const lastSeq = Number(host.cursor);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > lastSeq) throw new DaemonStoreError('invalid_cursor');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new DaemonStoreError('invalid_limit');
    const events: HostEvent[] = []; let bytes = 0;
    for (const row of this.#db.prepare('SELECT payload FROM received_events WHERE host_id=? AND host_seq>? ORDER BY host_seq LIMIT ?').iterate(scope.hostInstanceId, afterSeq, limit)) {
      const payload = String(row.payload); const size = Buffer.byteLength(payload);
      if (events.length && bytes + size > 1024 * 1024) break;
      const event = JSON.parse(payload) as HostEvent;
      if (event.seq !== afterSeq + events.length + 1) throw new DaemonStoreError('observation_gap');
      events.push(event); bytes += size;
    }
    if (!events.length && afterSeq < lastSeq) throw new DaemonStoreError('observation_gap');
    return { events, nextSeq: events.at(-1)?.seq ?? afterSeq, lastSeq };
  }
  #admission<T>(work: (allowed: boolean) => T): T { return this.#service ? this.#service.admission(work) : work(true); }
  /** Repeated inside the admission transaction after asynchronous filesystem checks. */
  verifyRecovery(input: RegisteredStartInput, now = Date.now(), accepted = false) {
    const recovery=input.recovery;
    if(recovery){const prior=this.agents.start(recovery.priorCommandId);if(prior)this.history.assertReadable(prior.request.command.scope.hostInstanceId);}
    if(!recovery)throw new DaemonStoreError('recovery_reference_required');
    const current=this.inspectTask(input.taskId);
    if(current.start?.commandId!==(accepted?input.command.commandId:recovery.priorCommandId))throw new DaemonStoreError('recovery_predecessor_changed');
    const prior=this.agents.start(recovery.priorCommandId);
    if(!prior||prior.request.taskId!==input.taskId||prior.request.command.scope.attemptId!==recovery.priorAttemptId)throw new DaemonStoreError('recovery_scope_mismatch');
    if(prior.registrationId!==input.registrationId||prior.revision!==input.expectedRevision)throw new DaemonStoreError('recovery_registration_changed');
    const agent=this.agents.requireUsable(input.registrationId,input.expectedRevision,input.taskId);
    const stable=(a:typeof agent)=>{const {checkedAt:_checked,...probe}=a.probe;return canonical({...a,probe});};
    if(JSON.stringify(stable(agent))!==JSON.stringify(stable(prior.snapshot)))throw new DaemonStoreError('recovery_registration_changed');
    const fixed=(execution:RegisteredStartInput['execution'])=>canonical({toolProfile:effectiveToolProfile(execution.toolProfile),allowedFiles:execution.allowedFiles,skills:execution.skills??[],outputs:parseArtifactOutputs(execution.outputs)});
    if(JSON.stringify(fixed(input.execution))!==JSON.stringify(fixed(prior.request.execution))||
      JSON.stringify([...prior.request.execution.allowedFiles].sort())!==JSON.stringify(parseArtifactOutputs(prior.request.execution.outputs).map(o=>o.path).sort()))throw new DaemonStoreError('recovery_contract_changed');
    if(this.#db.prepare('SELECT 1 FROM task_cancellations WHERE task_id=?').get(input.taskId))throw new DaemonStoreError('recovery_cancelled');
    const old=this.inspectTask(input.taskId,recovery.priorAttemptId);
    if(old.host?.status!=='exit_recorded'||old.start?.status!=='exit_recorded')throw new DaemonStoreError('recovery_execution_not_stopped');
    const events=this.#db.prepare("SELECT payload FROM received_events WHERE host_id=? AND json_extract(payload,'$.type') IN ('session.bound','execution.ended','native.exited','host.failed','execution.cancel_requested') ORDER BY host_seq")
      .all(old.host.scope.hostInstanceId).map(row=>JSON.parse(String(row.payload)));
    const sessions=events.filter(e=>e.type==='session.bound');
    if(!sessions.length||sessions.some(e=>e.nativeSessionId!==recovery.nativeSessionId))throw new DaemonStoreError('recovery_session_mismatch');
    const ended=events.filter(e=>e.type==='execution.ended'),exit=[...events].reverse().find(e=>e.type==='native.exited'||e.type==='host.failed');
    if(events.some(e=>e.type==='execution.cancel_requested'))throw new DaemonStoreError('recovery_cancelled');
    if(ended.length!==1||!['failed','interrupted'].includes(ended[0].status)||!exit||exit.seq<=ended[0].seq||exit.turnEndObserved!==true)throw new DaemonStoreError('recovery_outcome_unconfirmed');
    let first=prior;const visited=new Set<string>();
    while(first.request.recovery){
      if(visited.has(first.request.command.commandId))throw new DaemonStoreError('recovery_history_corrupt');visited.add(first.request.command.commandId);
      const parent=this.agents.start(first.request.recovery.priorCommandId);
      if(!parent||parent.request.taskId!==input.taskId)throw new DaemonStoreError('recovery_history_corrupt');first=parent;
    }
    const deadline=Date.parse(first.request.command.issuedAt)+first.request.execution.executionTimeoutMs;
    if(!Number.isFinite(deadline)||deadline<=now)throw new DaemonStoreError('recovery_deadline_expired');
    if(input.execution.executionTimeoutMs>first.request.execution.executionTimeoutMs)throw new DaemonStoreError('recovery_deadline_extended');
    return {prior,deadline};
  }
  releaseHistory(taskId:string,attemptId:string,value:unknown,dataDirectory:string,now=Date.now()) {
    const receipt=parseExecutionHistoryRelease(value);
    return this.#tx(()=>{
      const snapshot=this.inspectTask(taskId,attemptId),host=snapshot.host;
      if(!snapshot.start||!host||!sameHostScope(host.scope,receipt.scope)||attemptId!==receipt.scope.attemptId)throw new DaemonStoreError('history_release_conflict');
      const prior=this.history.get(host.scope.hostInstanceId);
      if(prior){if(historyDigest(prior.receipt)!==historyDigest(receipt))throw new DaemonStoreError('history_release_conflict');return this.history.summary(host.scope.hostInstanceId)!;}
      this.assertArtifactRelease(taskId,attemptId,now);
      const id=host.scope.hostInstanceId,copy=this.executionEvidence.get(id),seal=this.hostSeal(id),observed=this.observationReceipt(id),gap=this.#db.prepare('SELECT last_seq,acked_seq FROM host_gap_stream WHERE host_id=?').get(id);
      if(!seal||seal.sealId!==receipt.sealId||seal.finalSeq!==receipt.finalSeq||!copy?.manifest||copy.state!=='complete'||copy.manifest.evidenceId!==receipt.evidenceId||copy.manifest.sealId!==receipt.sealId||copy.manifest.approvals.finalSeq!==receipt.approvalThroughSeq||copy.controlAck!==receipt.finalSeq||copy.approvalAck!==receipt.approvalThroughSeq||observed.sourceThroughSeq!==receipt.finalSeq||observed.receivedThroughSeq!==receipt.finalSeq||Number(this.#db.prepare('SELECT count(*) n FROM host_platform_receipts WHERE host_id=?').get(id)!.n)!==receipt.finalSeq||Number(gap?.last_seq??0)!==receipt.gapThroughSeq||Number(gap?.acked_seq??0)!==receipt.gapThroughSeq)throw new DaemonStoreError('history_receipts_incomplete');
      if(this.#db.prepare("SELECT 1 FROM source_rechecks WHERE host_id=? AND json_extract(record,'$.state') IN ('queued','reading') LIMIT 1").get(id)||['waiting','reading'].includes(this.sourceCollection(id).repair?.phase??''))throw new DaemonStoreError('history_recheck_active');
      const approvals=new Map<string,any>();for(const row of this.#db.prepare('SELECT record FROM host_approval_evidence_copy WHERE host_id=? ORDER BY seq').iterate(id)){const r=JSON.parse(String(row.record));approvals.set(r.state.request.scope.interactionId,r);}
      if([...approvals.values()].some(r=>['pending','dispatching'].includes(r.state.status)||r.outbox.some((o:{status:string})=>['pending','claimed'].includes(o.status))))throw new DaemonStoreError('history_approval_unsettled');
      const first=this.#db.prepare('SELECT payload FROM received_events WHERE host_id=? AND host_seq=1').get(id),pid=first?JSON.parse(String(first.payload)).pid:undefined;
      const registration=this.hosts().find(h=>h.scope.hostInstanceId===id)!,binding=this.agents.start(snapshot.start.commandId)!;
      const expected=join(dirname(snapshot.task.directory),binding.request.recovery?'execution-'+encodeURIComponent(attemptId):'execution');
      requireExitedSource(pid,host.executionStopped&&!existsSync(join(expected,'host-control.json')));
      if(registration.stateDirectory!==expected)throw new DaemonStoreError('history_source_path_invalid');
      checkHistoryDirectory(dataDirectory,expected);
      return this.history.begin(receipt,expected,pid,now);
    });
  }
  assertArtifactRelease(taskId:string,attemptId:string,now=Date.now()) {
    const target=this.inspectTask(taskId,attemptId),current=this.inspectTask(taskId);
    if(!target.start||!target.host?.executionStopped||!current.start||!current.host?.executionStopped)throw new DaemonStoreError('artifact_execution_not_stopped');
    for(const start of [target.start,current.start]) {
      const binding=this.agents.start(start.commandId);
      if(!binding||binding.request.taskId!==taskId)throw new DaemonStoreError('artifact_scope_mismatch');
      const deadline=Date.parse(binding.request.command.issuedAt)+binding.request.execution.executionTimeoutMs;
      if(!Number.isFinite(deadline)||deadline>now)throw new DaemonStoreError('artifact_recovery_window_open');
    }
  }
  taskAttempts(taskId:string, afterAttemptId:string|null=null, limit=64) {
    if(!this.workspaces.task(taskId))throw new DaemonStoreError('task_not_found');
    if(!Number.isSafeInteger(limit)||limit<1||limit>64)throw new DaemonStoreError('invalid_limit');
    const cursor=afterAttemptId===null?0:this.#db.prepare('SELECT rowid FROM task_attempts WHERE task_id=? AND attempt_id=?').get(taskId,afterAttemptId)?.rowid;
    if(cursor===undefined)throw new DaemonStoreError('invalid_cursor');
    const rows=this.#db.prepare('SELECT command_id,attempt_id,prior_command_id,preserved_collection_id FROM task_attempts WHERE task_id=? AND rowid>? ORDER BY rowid LIMIT ?').all(taskId,cursor,limit+1);
    const items=rows.slice(0,limit).map(row=>({
      commandId:String(row.command_id),attemptId:String(row.attempt_id),priorCommandId:row.prior_command_id===null?null:String(row.prior_command_id),
      preservedCollectionId:row.preserved_collection_id===null?null:String(row.preserved_collection_id),receipt:this.startReceipt(String(row.command_id)),
    }));
    return {items,nextAfterAttemptId:rows.length>limit?items.at(-1)!.attemptId:null};
  }
  #restorePredecessor(commandId:string) {
    const row=this.#db.prepare('SELECT prior_command_id FROM task_attempts WHERE command_id=?').get(commandId);
    if(row?.prior_command_id)this.#db.prepare('UPDATE workspace_starts SET command_id=? WHERE command_id=?').run(row.prior_command_id,commandId);
    else this.#db.prepare('DELETE FROM workspace_starts WHERE command_id=?').run(commandId);
  }
  acceptStart(commandValue: unknown, plan: HostRegistration, now: number, taskId?: string, agentBinding?: AgentStartBinding, preserved?: ArtifactCollection): StartReceipt {
    const command = parseLocalStartCommand(commandValue); const binding = registration(plan); const timestamp = this.#time(now);
    if (!sameHostScope(command.scope, binding.scope)) throw new DaemonStoreError('start_scope_mismatch');
    const payload = JSON.stringify(canonical({ command, plan, ...(taskId === undefined ? {} : { taskId }), ...(agentBinding === undefined ? {} : { agentBinding }) }));
    return this.#admission(allowed => this.#tx(() => {
      const old = this.#db.prepare('SELECT payload,receipt FROM start_commands WHERE command_id=?').get(command.commandId);
      if (old) {
        if (agentBinding) {
          const original = this.agents.start(command.commandId);
          if (!original || JSON.stringify(canonical(original.request)) !== JSON.stringify(canonical(agentBinding.request))) throw new DaemonStoreError('protocol_conflict');
          return JSON.parse(String(old.receipt));
        }
        if (old.payload !== payload) throw new DaemonStoreError('protocol_conflict');
        return JSON.parse(String(old.receipt));
      }
      let reason: string | null = !allowed ? 'daemon_stopped' : taskId === undefined ? null : this.workspaces.admissionReason(taskId,agentBinding?.request.recovery?.priorCommandId);
      if (taskId && this.#db.prepare('SELECT 1 FROM task_cancellations WHERE task_id=?').get(taskId)) reason = 'cancelled_before_launch';
      if (agentBinding) {
        if (!taskId) throw new DaemonStoreError('agent_task_required');
        this.agents.requireUsable(agentBinding.registrationId, agentBinding.revision, taskId);
        if(!reason&&agentBinding.request.recovery){
          const proof=this.verifyRecovery(agentBinding.request,now);
          if(!preserved)throw new DaemonStoreError('recovery_outputs_not_preserved');
          const manifest=parseArtifactCollection(preserved,{taskId,attemptId:proof.prior.request.command.scope.attemptId,outputs:parseArtifactOutputs(proof.prior.request.execution.outputs)});
          if(manifest.issues.some(issue=>issue.code!=='missing'))throw new DaemonStoreError('recovery_outputs_not_preserved');
        }
      }
      if (!reason) {
        if (now >= Date.parse(command.expiresAt)) reason = 'command_expired';
        else if (now < Date.parse(command.issuedAt)) reason = 'command_not_yet_valid';
        else if (this.#db.prepare('SELECT 1 FROM task_attempts WHERE attempt_id=?').get(command.scope.attemptId)) reason = 'attempt_or_host_already_bound';
        else if (this.#db.prepare('SELECT 1 FROM hosts WHERE host_id=? OR attempt_id=? OR directory=?').get(binding.scope.hostInstanceId, binding.scope.attemptId, binding.stateDirectory)) reason = 'attempt_or_host_already_bound';
        else if (this.#db.prepare("SELECT 1 FROM hosts WHERE json_extract(scope,'$.sessionBindingId')=?").get(binding.scope.sessionBindingId)) reason = 'session_binding_already_used';
        else if (this.hosts().some(host=>!this.executionStopped(host.scope.hostInstanceId))) reason = 'capacity_busy';
      }
      const receipt: StartReceipt = { commandId: command.commandId, scope: command.scope, status: reason ? 'rejected' : 'accepted', reason, receivedAt: timestamp, updatedAt: timestamp };
      this.#db.prepare('INSERT INTO start_commands(command_id,payload,receipt) VALUES(?,?,?)').run(command.commandId, payload, JSON.stringify(receipt));
      if (!reason) {
        this.#db.prepare('INSERT INTO hosts(host_id,attempt_id,scope,directory) VALUES(?,?,?,?)').run(binding.scope.hostInstanceId, binding.scope.attemptId, JSON.stringify(binding.scope), binding.stateDirectory);
        this.#db.prepare('INSERT INTO start_intents(command_id,host_id,plan) VALUES(?,?,?)').run(command.commandId, binding.scope.hostInstanceId, JSON.stringify(plan));
      }
      if (!reason && taskId !== undefined){
        this.workspaces.bindStart(command.commandId, taskId,agentBinding?.request.recovery?.priorCommandId);
        this.#db.prepare('INSERT INTO task_attempts VALUES(?,?,?,?,?)').run(command.commandId,taskId,command.scope.attemptId,agentBinding?.request.recovery?.priorCommandId??null,preserved?.collectionId??null);
      }
      if (agentBinding) this.agents.bind(command.commandId, agentBinding);
      return this.#saveReceipt(receipt);
    }));
  }
  isUnclaimed(hostId: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM start_intents i JOIN start_commands c USING(command_id) WHERE i.host_id=? AND json_extract(c.receipt,'$.status')='accepted'").get(hostId);
  }
  claimStart(now: number): { commandId: string; plan: HostRegistration } | undefined {
    const timestamp = this.#time(now);
    return this.#admission(allowed => this.#tx(() => {
      const row = this.#db.prepare("SELECT c.command_id,c.payload,c.receipt,i.plan,h.cursor,h.status FROM start_commands c JOIN start_intents i USING(command_id) JOIN hosts h ON h.host_id=i.host_id WHERE json_extract(c.receipt,'$.status')='accepted' ORDER BY c.rowid LIMIT 1").get();
      if (!row) return undefined;
      const receipt: StartReceipt = JSON.parse(String(row.receipt)); const command: LocalStartCommand = JSON.parse(String(row.payload)).command;
      if (!allowed || now >= Date.parse(command.expiresAt)) {
        if (Number(row.cursor) === 0 && row.status === 'registered') {
          this.#restorePredecessor(receipt.commandId);
          this.#db.prepare('DELETE FROM start_intents WHERE command_id=?').run(receipt.commandId);
          this.#db.prepare('DELETE FROM hosts WHERE host_id=?').run(receipt.scope.hostInstanceId);
          this.#saveReceipt({ ...receipt, status: 'rejected', reason: allowed ? 'expired_before_launch' : 'daemon_stopped', updatedAt: timestamp });
        } else this.#saveReceipt({ ...receipt, status: 'launch_unknown', reason: 'unexpected_execution_evidence', updatedAt: timestamp });
        return undefined;
      }
      if (this.hosts().some(host=>host.scope.hostInstanceId!==receipt.scope.hostInstanceId&&!this.executionStopped(host.scope.hostInstanceId))) {
        this.#saveReceipt({ ...receipt, status: 'launch_unknown', reason: 'capacity_changed_before_launch', updatedAt: timestamp });
        return undefined;
      }
      this.#saveReceipt({ ...receipt, status: 'launching', reason: null, updatedAt: timestamp });
      return { commandId: receipt.commandId, plan: JSON.parse(String(row.plan)) };
    }));
  }
  /** Called only when the preflight failed and launch has not been invoked in this process. */
  rejectBeforeLaunch(commandId:string,now:number):void {
    const updatedAt=this.#time(now);
    this.#tx(()=>{
      const receipt=this.startReceipt(commandId);if(!receipt||receipt.status!=='launching')throw new DaemonStoreError('invalid_start_transition');
      const host=this.#db.prepare('SELECT cursor,status FROM hosts WHERE host_id=?').get(receipt.scope.hostInstanceId);
      if(!host||host.cursor!==0||host.status!=='registered'){
        this.#saveReceipt({...receipt,status:'launch_unknown',reason:'unexpected_execution_evidence',updatedAt});return;
      }
      this.#restorePredecessor(commandId);
      this.#db.prepare('DELETE FROM start_intents WHERE command_id=?').run(commandId);
      this.#db.prepare('DELETE FROM hosts WHERE host_id=?').run(receipt.scope.hostInstanceId);
      this.#saveReceipt({...receipt,status:'rejected',reason:'preflight_rejected',updatedAt});
    });
  }
  markLaunchUnknown(commandId: string, now: number): void {
    const timestamp = this.#time(now);
    this.#tx(() => {
      const row = this.#db.prepare('SELECT receipt FROM start_commands WHERE command_id=?').get(commandId);
      if (!row) throw new DaemonStoreError('unknown_start_command');
      const receipt: StartReceipt = JSON.parse(String(row.receipt));
      if (receipt.status === 'launching') this.#saveReceipt({ ...receipt, status: 'launch_unknown', reason: 'launch_confirmation_missing', updatedAt: timestamp });
    });
  }
  reconcileStarts(now: number): void {
    const timestamp = this.#time(now);
    this.#tx(() => {
      const rows = this.#db.prepare('SELECT c.receipt,h.status,h.host_id FROM start_intents i JOIN start_commands c USING(command_id) JOIN hosts h ON h.host_id=i.host_id').all();
      for (const row of rows) {
        const receipt: StartReceipt = JSON.parse(String(row.receipt));
        if (receipt.status === 'accepted' || receipt.status === 'rejected' || receipt.status === 'exit_recorded') continue;
        let status: StartReceipt['status'] = receipt.status;
        if (row.status === 'exit_recorded') status = 'exit_recorded';
        else if (row.status === 'attached' && this.#db.prepare("SELECT 1 FROM received_events WHERE host_id=? AND json_extract(payload,'$.type')='session.bound' LIMIT 1").get(String(row.host_id))) status = 'running';
        else if (row.status === 'execution_unknown' || row.status === 'needs_attention') status = 'launch_unknown';
        if (status !== receipt.status) this.#saveReceipt({ ...receipt, status, reason: status === 'launch_unknown' ? 'execution_unconfirmed' : null, updatedAt: timestamp });
      }
    });
  }
  observationReceipt(hostId:string):ObservationReceipt {
    const host=this.#db.prepare('SELECT scope,cursor FROM hosts WHERE host_id=?').get(hostId);
    if(!host)throw new DaemonStoreError('unknown_host');
    const receivedRanges=sequenceRanges(this.#db.prepare('SELECT host_seq FROM received_events WHERE host_id=? ORDER BY host_seq').all(hostId).map(r=>Number(r.host_seq)));
    const sourceThroughSeq=Math.max(Number(this.#db.prepare('SELECT source_through_seq FROM host_event_frontiers WHERE host_id=?').get(hostId)?.source_through_seq??0),receivedRanges.at(-1)?.[1]??0,Number(host.cursor));
    return {protocolVersion:1,scope:parseHostScope(JSON.parse(String(host.scope))),receivedRanges,receivedThroughSeq:receivedRanges[0]?.[0]===1?receivedRanges[0][1]:0,sourceThroughSeq};
  }
  sourceCollection(hostId:string):SourceCollection {
    const row=this.#db.prepare('SELECT record FROM host_source_collection WHERE host_id=?').get(hostId);
    if(row)return JSON.parse(String(row.record));
    // Older stores have no durable scan cursor. Re-reading their prefix is safe.
    this.observationReceipt(hostId);
    return {scannedThroughSeq:0,repair:null};
  }
  #saveCollection(hostId:string,state:SourceCollection):void {
    this.#db.prepare('INSERT INTO host_source_collection VALUES(?,?) ON CONFLICT(host_id) DO UPDATE SET record=excluded.record').run(hostId,JSON.stringify(state));
    this.sourceGaps.reconcile(hostId);
  }
  claimSourceRepair(hostId:string,now=Date.now()):SourceRepair|null {
    return this.#tx(()=>{
      const state=this.sourceCollection(hostId),receipt=this.observationReceipt(hostId);
      reconcileSourceRepair(state,receipt.receivedThroughSeq,now);
      const repair=state.repair;
      if(repair?.phase==='waiting'&&now>=repair.nextRetryAt){
        repair.phase='reading';repair.attempts++;repair.afterSeq=receipt.receivedThroughSeq;repair.targetSeq=state.scannedThroughSeq;
      }
      this.#saveCollection(hostId,state);
      return repair?.phase==='reading'?repair:null;
    });
  }
  failSourceRepair(hostId:string,attempt:number,now=Date.now()):void {
    this.#tx(()=>{
      const state=this.sourceCollection(hostId);
      if(state.repair?.phase==='reading'&&state.repair.attempts===attempt){
        finishSourceRepair(state.repair,now,'source_unavailable');this.#saveCollection(hostId,state);
      }
    });
  }
  ingestWindow(hostId:string,value:unknown,repairAttempt?:number,now=Date.now()):ObservationReceipt {
    const window=parseObservationWindow(value);
    return this.#tx(()=>{
      const before=this.observationReceipt(hostId),scope=before.scope;
      if(!sameHostScope(scope,window.scope))throw new DaemonStoreError('event_scope_mismatch');
      const collection=this.sourceCollection(hostId);
      if(repairAttempt!==undefined&&(collection.repair?.phase!=='reading'||collection.repair.attempts!==repairAttempt||collection.repair.afterSeq!==window.afterSeq))throw new DaemonStoreError('stale_source_repair');
      const seal=this.hostSeal(hostId);
      if(seal&&window.lastSeq>seal.finalSeq)throw new DaemonStoreError('seal_conflict');
      let bytes=0;
      for(const event of window.events){
        if(typeof event.type!=='string'||!event.type)throw new DaemonStoreError('invalid_event_page');
        if(event.seq===1&&event.type!=='host.started'||event.type==='host.started'&&!sameHostScope(scope,event as unknown as HostScope))throw new DaemonStoreError('event_scope_mismatch');
        if(event.type==='approval.requested'&&!sameHostScope(scope,(event.request as {scope:HostScope})?.scope??{} as HostScope))throw new DaemonStoreError('event_scope_mismatch');
        const payload=JSON.stringify(canonical(event));bytes+=Buffer.byteLength(payload);
        if(bytes>1024*1024+4096)throw new DaemonStoreError('event_limit');
        const old=this.#db.prepare('SELECT payload FROM received_events WHERE host_id=? AND host_seq=?').get(hostId,event.seq);
        if(old){if(old.payload==='null'?!this.history.matches(hostId,'events',event.seq,event):old.payload!==payload)throw new DaemonStoreError('event_conflict');}
        else this.#db.prepare('INSERT INTO received_events(host_id,host_seq,payload) VALUES(?,?,?)').run(hostId,event.seq,payload);
      }
      this.#db.prepare('INSERT INTO host_event_frontiers VALUES(?,?) ON CONFLICT(host_id) DO UPDATE SET source_through_seq=max(source_through_seq,excluded.source_through_seq)').run(hostId,Math.max(before.sourceThroughSeq,window.lastSeq));
      const receipt=this.observationReceipt(hostId);
      this.#db.prepare('UPDATE hosts SET cursor=? WHERE host_id=?').run(receipt.receivedThroughSeq,hostId);
      if(window.afterSeq<=collection.scannedThroughSeq)collection.scannedThroughSeq=Math.max(collection.scannedThroughSeq,window.nextSeq);
      if(repairAttempt!==undefined){
        const repair=collection.repair!;repair.afterSeq=window.nextSeq;
        if(window.nextSeq>=repair.targetSeq)finishSourceRepair(repair,now);
      }
      reconcileSourceRepair(collection,receipt.receivedThroughSeq,now);
      this.#saveCollection(hostId,collection);
      return receipt;
    });
  }
  ingest(hostId: string, page: { events: HostEvent[]; nextSeq: number; lastSeq: number }): number {
    return this.#tx(() => {
      const host = this.#db.prepare('SELECT cursor,scope FROM hosts WHERE host_id=?').get(hostId);
      if (!host) throw new DaemonStoreError('unknown_host');
      let cursor = Number(host.cursor); const scope = parseHostScope(JSON.parse(String(host.scope)));
      const seal=this.hostSeal(hostId);
      if(seal&&page.lastSeq>seal.finalSeq)throw new DaemonStoreError('seal_conflict');
      if (!Array.isArray(page.events) || page.events.length > 64 || !Number.isSafeInteger(page.lastSeq) || page.lastSeq < cursor ||
        !Number.isSafeInteger(page.nextSeq) || page.nextSeq < 0 || page.nextSeq > page.lastSeq) throw new DaemonStoreError('invalid_event_page');
      let previous: number | undefined;
      for (const event of page.events) {
        if (!event || typeof event.type !== 'string' || !event.type || !Number.isSafeInteger(event.seq) || event.seq < 1 || event.seq > page.lastSeq || (previous !== undefined && event.seq !== previous + 1)) throw new DaemonStoreError('event_gap');
        previous = event.seq;
        if (event.seq === 1 && event.type !== 'host.started') throw new DaemonStoreError('event_scope_mismatch');
        if (event.type === 'host.started' && !sameHostScope(scope, event as unknown as HostScope)) throw new DaemonStoreError('event_scope_mismatch');
        if (event.type === 'approval.requested' && !sameHostScope(scope, (event.request as { scope: HostScope })?.scope ?? {} as HostScope)) throw new DaemonStoreError('event_scope_mismatch');
        const payload = JSON.stringify(canonical(event));
        if (Buffer.byteLength(payload) > 1024 * 1024 + 64) throw new DaemonStoreError('event_limit');
        const prior = this.#db.prepare('SELECT payload FROM received_events WHERE host_id=? AND host_seq=?').get(hostId, event.seq);
        if(prior&&(prior.payload==='null'?!this.history.matches(hostId,'events',event.seq,event):prior.payload!==payload))throw new DaemonStoreError('event_conflict');
        if (event.seq <= cursor) {
          if(!prior)throw new DaemonStoreError('event_conflict');
          continue;
        }
        if (event.seq !== cursor + 1) throw new DaemonStoreError('event_gap');
        if(!prior)this.#db.prepare('INSERT INTO received_events(host_id,host_seq,payload) VALUES(?,?,?)').run(hostId, event.seq, payload);
        cursor = event.seq;
      }
      if ((previous !== undefined && page.nextSeq !== previous) || (previous === undefined && page.nextSeq !== cursor)) throw new DaemonStoreError('invalid_event_page');
      if (previous === undefined && page.lastSeq !== cursor) throw new DaemonStoreError('event_gap');
      if(this.#db.prepare('SELECT 1 FROM host_event_frontiers WHERE host_id=?').get(hostId)){
        this.#db.prepare('UPDATE host_event_frontiers SET source_through_seq=max(source_through_seq,?) WHERE host_id=?').run(page.lastSeq,hostId);
        cursor=this.observationReceipt(hostId).receivedThroughSeq;
      }
      this.#db.prepare('UPDATE hosts SET cursor=? WHERE host_id=?').run(cursor, hostId); return cursor;
    });
  }
}
