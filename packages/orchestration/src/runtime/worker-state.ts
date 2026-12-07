import type { ControlInbox, WorkerLease } from '../control-inbox.ts';
import type { DemoEngine } from './demo-engine.ts';

export function initializeWorkerState(inbox: ControlInbox) {
  inbox.db.exec('CREATE TABLE IF NOT EXISTS orchestration_worker_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),record TEXT NOT NULL)');
}
export function recordWorkerState(inbox: ControlInbox, lease: WorkerLease, engine: DemoEngine) {
  inbox.write(lease,()=>inbox.db.prepare('INSERT INTO orchestration_worker_state VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET record=excluded.record').run(JSON.stringify({epoch:lease.epoch,observedAt:Date.now(),online:engine.online,inventory:engine.inventory})));
}
export function readWorkerState(inbox: ControlInbox) {
  const lease=inbox.db.prepare('SELECT owner,epoch,expires_at FROM orchestration_worker_lease WHERE singleton=1').get();
  const row=inbox.db.prepare('SELECT record FROM orchestration_worker_state WHERE singleton=1').get();
  const state=row?JSON.parse(String(row.record)):null;
  return {
    available:!!lease&&Number(lease.expires_at)>Date.now(),
    epoch:lease?Number(lease.epoch):null,
    pending:Number(inbox.db.prepare("SELECT COUNT(*) n FROM orchestration_controls WHERE state='pending'").get()!.n),
    observedAt:state && lease && state.epoch===lease.epoch?state.observedAt:null,
    online:state && lease && state.epoch===lease.epoch?state.online:false,
    inventory:state && lease && state.epoch===lease.epoch?state.inventory:null,
  };
}

export function bindWorkerScope(inbox: ControlInbox, teamId: string) {
  if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(teamId))throw Error('invalid_worker_team');
  inbox.db.exec('CREATE TABLE IF NOT EXISTS orchestration_database_scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1),team_id TEXT NOT NULL)');
  let row=inbox.db.prepare('SELECT team_id FROM orchestration_database_scope WHERE singleton=1').get();
  if(!row){inbox.db.prepare('INSERT OR IGNORE INTO orchestration_database_scope VALUES(1,?)').run(teamId);row=inbox.db.prepare('SELECT team_id FROM orchestration_database_scope WHERE singleton=1').get();}
  if(row?.team_id!==teamId)throw Error('worker_database_scope_mismatch');
}
