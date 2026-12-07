import { randomUUID } from 'node:crypto';
import { isAsyncFunction } from 'node:util/types';
import type { DatabaseSync } from 'node:sqlite';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
const operations = ['run.create', 'run.cancel', 'run.decide', 'run.recheck', 'run.recover', 'supervisor.create', 'supervisor.control', 'catalog.save', 'skill.save', 'skill.lifecycle'] as const;
export type ControlOperation = typeof operations[number];
export interface ControlRequest {
  teamId: string; actorId: string; requestId: string; operation: ControlOperation; payload: JsonValue;
}
export interface ControlReceipt {
  id: string; teamId: string; actorId: string; requestId: string; operation: ControlOperation;
  state: 'pending' | 'applied' | 'rejected'; result: JsonValue; error: string | null;
  createdAt: number; settledAt: number | null;
}
export interface WorkerLease { owner: string; epoch: number; expiresAt: number }
/** Only explicit domain refusals are stored. Unexpected/transient errors roll back. */
export class ControlRejection extends Error {
  constructor(code: string) {
    if (!/^[a-z][a-z0-9_]{0,79}$/.test(code)) throw Error('invalid_control_error');
    super(code);
  }
}
const maxBytes = 2 * 1024 * 1024;
function encode(value: unknown): string {
  const ancestors = new Set<object>();
  const visit = (v: unknown, depth: number): JsonValue => {
    if (depth > 40) throw Error('invalid_control_json');
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v !== 'object' || !v || ancestors.has(v)) throw Error('invalid_control_json');
    ancestors.add(v);
    try {
      if (Array.isArray(v)) return Array.from(v, item => visit(item, depth + 1));
      if (![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw Error('invalid_control_json');
      const out: Record<string, JsonValue> = Object.create(null);
      for (const key of Object.keys(v).sort()) out[key] = visit((v as Record<string, unknown>)[key], depth + 1);
      return out;
    } finally { ancestors.delete(v); }
  };
  const encoded = JSON.stringify(visit(value, 0));
  if (Buffer.byteLength(encoded) > maxBytes) throw Error('control_payload_too_large');
  return encoded;
}
function scope(teamId: string, actorId: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(teamId) || typeof actorId !== 'string' || !actorId.length || actorId.length > 256 || /[\x00-\x1f\x7f]/.test(actorId)) throw Error('invalid_control_scope');
}
function ownerId(owner: string) { if (typeof owner !== 'string' || !/^[\w.-]{1,128}$/.test(owner)) throw Error('invalid_worker_owner'); }
function duration(ttlMs: number) { if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60000) throw Error('invalid_worker_lease_duration'); }
function receipt(row: Record<string, unknown>): ControlReceipt {
  return { id: String(row.id), teamId: String(row.team_id), actorId: String(row.actor_id), requestId: String(row.request_id), operation: row.operation as ControlOperation,
    state: row.state as ControlReceipt['state'], result: row.result === null ? null : JSON.parse(String(row.result)), error: row.error === null ? null : String(row.error), createdAt: Number(row.created_at), settledAt: row.settled_at === null ? null : Number(row.settled_at) };
}

/** Shares the domain DB connection so control acknowledgement and domain writes commit together. */
export class ControlInbox {
  readonly db: DatabaseSync;
  private readonly clock: () => number;
  constructor(db: DatabaseSync, clock: () => number = Date.now) {
    this.db = db; this.clock = clock;
    db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_worker_lease (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner TEXT NOT NULL,
        epoch INTEGER NOT NULL CHECK(epoch>0), expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_controls (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL, actor_id TEXT NOT NULL, request_id TEXT NOT NULL,
        operation TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','applied','rejected')),
        result TEXT, error TEXT, created_at INTEGER NOT NULL, settled_at INTEGER,
        UNIQUE(team_id,actor_id,request_id)
      );
      CREATE INDEX IF NOT EXISTS orchestration_pending ON orchestration_controls(state);
    `);
  }
  private now() { const value = this.clock(); if (!Number.isSafeInteger(value) || value < 0) throw Error('invalid_worker_clock'); return value; }
  private transaction<T>(work: () => T): T {
    if (this.db.isTransaction) throw Error('control_transaction_already_open');
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.db.exec('COMMIT'); return value; }
    catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
  }
  enqueue(input: ControlRequest, sameInput?: (prior: JsonValue, current: JsonValue) => boolean): ControlReceipt {
    scope(input.teamId, input.actorId);
    if (typeof input.requestId !== 'string' || !/^[\w.-]{1,128}$/.test(input.requestId) || !operations.includes(input.operation)) throw Error('invalid_control_request');
    const payload = encode(input.payload);
    if (this.db.isTransaction) throw Error('control_transaction_already_open');
    const existing = (): ControlReceipt | null => {
      const old = this.db.prepare('SELECT * FROM orchestration_controls WHERE team_id=? AND actor_id=? AND request_id=?').get(input.teamId, input.actorId, input.requestId);
      if (old) {
        if (old.operation !== input.operation || (old.payload !== payload && !sameInput?.(JSON.parse(String(old.payload)),input.payload))) throw Error('control_request_conflict');
        return receipt(old);
      }
      return null;
    };
    // A retry only reads an immutable request identity and its committed receipt.
    // Do not make it wait for a writer; concurrent first submissions recheck below.
    const prior = existing();
    if (prior) return prior;
    return this.transaction(() => {
      const raced = existing();
      if (raced) return raced;
      const id = randomUUID();
      this.db.prepare("INSERT INTO orchestration_controls VALUES(?,?,?,?,?,?,'pending',NULL,NULL,?,NULL)").run(id, input.teamId, input.actorId, input.requestId, input.operation, payload, this.now());
      return this.get(input.teamId, input.actorId, id);
    });
  }
  get(teamId: string, actorId: string, id: string): ControlReceipt {
    scope(teamId, actorId);
    const row = this.db.prepare('SELECT * FROM orchestration_controls WHERE id=? AND team_id=? AND actor_id=?').get(id, teamId, actorId);
    if (!row) throw Error('control_not_found');
    return receipt(row);
  }
  /** Internal worker/gateway access. User-facing receipt reads must use get() with actor scope. */
  pending(id?: string): (ControlRequest & {id: string}) | null {
    const row = id === undefined
      ? this.db.prepare("SELECT * FROM orchestration_controls WHERE state='pending' ORDER BY rowid LIMIT 1").get()
      : this.db.prepare("SELECT * FROM orchestration_controls WHERE state='pending' AND id=?").get(id);
    if (!row) return null;
    return {id: String(row.id), teamId: String(row.team_id), actorId: String(row.actor_id), requestId: String(row.request_id), operation: row.operation as ControlOperation, payload: JSON.parse(String(row.payload))};
  }
  acquire(owner: string, ttlMs: number): WorkerLease {
    ownerId(owner); duration(ttlMs);
    return this.transaction(() => {
      const now = this.now(), prior = this.db.prepare('SELECT * FROM orchestration_worker_lease WHERE singleton=1').get();
      if (prior && Number(prior.expires_at) > now) {
        if (prior.owner !== owner) throw Error('worker_lease_busy');
        return { owner, epoch: Number(prior.epoch), expiresAt: Number(prior.expires_at) };
      }
      const epoch = Number(prior?.epoch ?? 0) + 1;
      if (!Number.isSafeInteger(epoch)) throw Error('worker_epoch_exhausted');
      const expiresAt = now + ttlMs;
      this.db.prepare('INSERT INTO orchestration_worker_lease VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner,epoch=excluded.epoch,expires_at=excluded.expires_at').run(owner, epoch, expiresAt);
      return { owner, epoch, expiresAt };
    });
  }
  assertLease(lease: WorkerLease) {
    const row = this.db.prepare('SELECT * FROM orchestration_worker_lease WHERE singleton=1').get();
    if (!row || row.owner !== lease.owner || row.epoch !== lease.epoch || Number(row.expires_at) <= this.now()) throw Error('worker_lease_lost');
  }
  renew(lease: WorkerLease, ttlMs: number): WorkerLease {
    duration(ttlMs);
    return this.transaction(() => {
      this.assertLease(lease);
      const expiresAt = this.now() + ttlMs;
      this.db.prepare('UPDATE orchestration_worker_lease SET expires_at=? WHERE singleton=1').run(expiresAt);
      return { owner: lease.owner, epoch: lease.epoch, expiresAt };
    });
  }
  release(lease: WorkerLease) {
    this.transaction(() => {
      this.assertLease(lease);
      this.db.prepare('UPDATE orchestration_worker_lease SET expires_at=0 WHERE singleton=1').run();
    });
  }
  /** Fences each short domain write. Never hold a transaction across network operations. */
  write<T>(lease: WorkerLease, work: () => T): T {
    if (isAsyncFunction(work)) throw Error('async_worker_transaction');
    return this.transaction(() => {
      this.assertLease(lease);
      const result = work();
      if (result && typeof (result as { then?: unknown }).then === 'function') throw Error('async_worker_transaction');
      this.assertLease(lease);
      return result;
    });
  }
  applyNext(lease: WorkerLease, handle: (request: ControlRequest) => JsonValue): ControlReceipt | null {
    if (isAsyncFunction(handle)) throw Error('async_worker_transaction');
    return this.write(lease, () => {
      const row = this.db.prepare("SELECT * FROM orchestration_controls WHERE state='pending' ORDER BY rowid LIMIT 1").get();
      if (!row) return null;
      let result: string | null = null, error: string | null = null;
      // Refused domain changes must roll back without discarding the refusal receipt.
      this.db.exec('SAVEPOINT control_domain');
      try {
        result = encode(handle({ teamId: String(row.team_id), actorId: String(row.actor_id), requestId: String(row.request_id), operation: row.operation as ControlOperation, payload: JSON.parse(String(row.payload)) }));
        this.db.exec('RELEASE control_domain');
      } catch (cause) {
        this.db.exec('ROLLBACK TO control_domain; RELEASE control_domain');
        if (!(cause instanceof ControlRejection)) throw cause;
        error = cause.message;
      }
      this.db.prepare('UPDATE orchestration_controls SET state=?,result=?,error=?,settled_at=? WHERE id=?').run(error ? 'rejected' : 'applied', result, error, this.now(), String(row.id));
      return this.get(String(row.team_id), String(row.actor_id), String(row.id));
    });
  }
}
