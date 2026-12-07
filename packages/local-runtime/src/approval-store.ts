import {ApprovalEvidenceStore} from './approval-evidence-store.ts';
import {sameHostScope} from '@agent-console/contracts';
import type {HostScope} from '@agent-console/contracts';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { parseApprovalRequest, parseApprovalResponse, sameApprovalScope } from '@agent-console/contracts';
import type { ApprovalScope, ApprovalRequest, ApprovalResponse } from '@agent-console/contracts';
import { createApproval, respondToApproval, expireApproval, closeApproval, recordApprovalDelivery } from './approval.ts';
import type { ApprovalState, ApprovalEffect, ApprovalTransition } from './approval.ts';

type OutboxStatus = 'pending' | 'claimed' | 'done' | 'unknown' | 'cancelled';
export type DeliveryEvidence = 'native_accepted' | 'native_rejected' | 'unknown';
export interface ApprovalClaim {
  readonly effectId: string;
  readonly claimToken: string;
  readonly effect: ApprovalEffect;
}
export interface ApprovalOutboxEntry {
  readonly effectId: string;
  readonly kind: ApprovalEffect['type'];
  readonly status: OutboxStatus;
}
export class ApprovalStoreError extends Error {}
const key = (scope: ApprovalScope): string => JSON.stringify([
  scope.hostInstanceId, scope.attemptId, scope.sessionBindingId, scope.interactionId,
]);
function readState(value: unknown): ApprovalState {
  try {
    if (typeof value !== 'string') throw new Error();
    const r = JSON.parse(value);
    const request = parseApprovalRequest(r.request);
    const statuses = ['pending', 'dispatching', 'delivery_unknown', 'applied', 'rejected', 'expired', 'closed'];
    if (!statuses.includes(r.status) || Object.keys(r).some(k => !['request', 'status', 'response'].includes(k))) throw new Error();
    const response = r.response === undefined ? undefined : parseApprovalResponse(r.response);
    if (response && (!sameApprovalScope(response.scope, request.scope) || response.expectedRevision !== request.revision)) throw new Error();
    if (r.status === 'pending' && response) throw new Error();
    if (['dispatching', 'delivery_unknown', 'applied', 'rejected'].includes(r.status) && !response) throw new Error();
    return Object.freeze(response ? { request, status: r.status, response } : { request, status: r.status });
  } catch { throw new ApprovalStoreError('invalid_snapshot'); }
}
function validTime(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new ApprovalStoreError('invalid_clock');
}
/** Read retained host evidence after process exit; never creates or changes the database. */
export function readApprovalSnapshot(path: string, scope: ApprovalScope): ApprovalState {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    if (![1, 2].includes(Number(db.prepare('PRAGMA user_version').get()?.user_version))) throw new ApprovalStoreError('unsupported_store_version');
    const row = db.prepare('SELECT snapshot FROM approvals WHERE approval_key=?').get(key(scope));
    if (!row) throw new ApprovalStoreError('approval_not_found');
    const state = readState(row.snapshot);
    if (!sameApprovalScope(scope, state.request.scope)) throw new ApprovalStoreError('scope_mismatch');
    return state;
  } finally { db.close(); }
}
/** One local file, owned by the host. Network filesystems and shared untrusted directories are unsupported. */
export class ApprovalStore {
  #db: DatabaseSync;
  #evidence?:ApprovalEvidenceStore;
  #evidenceWrites:Array<{state:ApprovalState;event:string;now:number}>=[];
  constructor(path: string, scope?:HostScope) {
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    try {
      const version = this.#db.prepare('PRAGMA user_version').get()?.user_version;
      if (version !== 0 && version !== 1 && version !== 2) throw new ApprovalStoreError('unsupported_store_version');
      this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
      this.#tx(() => {
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS approvals (approval_key TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS approval_outbox (
            effect_id TEXT PRIMARY KEY, approval_key TEXT NOT NULL REFERENCES approvals(approval_key),
            kind TEXT NOT NULL CHECK(kind IN ('deliver','stop')),
            status TEXT NOT NULL CHECK(status IN ('pending','claimed','done','unknown','cancelled')),
            claim_token TEXT, UNIQUE(approval_key, kind)
          );
          CREATE TABLE IF NOT EXISTS approval_journal (
            id INTEGER PRIMARY KEY, approval_key TEXT NOT NULL REFERENCES approvals(approval_key),
            event TEXT NOT NULL, occurred_at INTEGER NOT NULL, snapshot TEXT NOT NULL
          );
        `);
        if (version === 1) {
          for (const row of this.#db.prepare('SELECT snapshot FROM approvals UNION ALL SELECT snapshot FROM approval_journal').iterate()) readState(row.snapshot);
        }
        this.#evidence=new ApprovalEvidenceStore(this.#db,version===0?scope:undefined);
        if(scope&&this.#evidence.scope&&!sameHostScope(scope,this.#evidence.scope))throw new ApprovalStoreError('scope_mismatch');
        this.#db.exec('PRAGMA user_version=2;');
      });
    } catch (error) { this.#db.close(); throw error; }
  }
  close(): void { this.#db.close(); }
  #tx<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    this.#evidenceWrites=[];
    try { this.#evidence?.assertOpen();const result = fn();for(const w of this.#evidenceWrites)this.#evidence?.append(w.event,w.now,w.state,this.outbox(w.state.request.scope));this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
    finally {this.#evidenceWrites=[];}
  }
  evidencePage(afterSeq=0,limit=64){if(!this.#evidence)throw Error('evidence_unsupported');return this.#evidence.page(afterSeq,limit);}
  sealEvidence(now=Date.now()){if(!this.#evidence)throw Error('evidence_unsupported');return this.#evidence.seal(now);}
  #state(scope: ApprovalScope): ApprovalState {
    const row = this.#db.prepare('SELECT snapshot FROM approvals WHERE approval_key=?').get(key(scope));
    if (!row) throw new ApprovalStoreError('approval_not_found');
    const state = readState(row.snapshot);
    if (!sameApprovalScope(scope, state.request.scope)) throw new ApprovalStoreError('scope_mismatch');
    return state;
  }
  get(scope: ApprovalScope): ApprovalState { return this.#state(scope); }
  #audit(state: ApprovalState, event: string, now: number): void {
    this.#db.prepare('INSERT INTO approval_journal(approval_key,event,occurred_at,snapshot) VALUES(?,?,?,?)')
      .run(key(state.request.scope), event, now, JSON.stringify(state));
    this.#evidenceWrites.push({state,event,now});
  }
  #save(change: ApprovalTransition, event: string, now: number): ApprovalState {
    const state = change.state; const scopeKey = key(state.request.scope);
    this.#db.prepare('UPDATE approvals SET snapshot=? WHERE approval_key=?').run(JSON.stringify(state), scopeKey);
    for (const effect of change.effects) {
      this.#db.prepare('INSERT INTO approval_outbox(effect_id,approval_key,kind,status) VALUES(?,?,?,?)')
        .run(randomUUID(), scopeKey, effect.type, 'pending');
    }
    if (!['pending', 'dispatching', 'delivery_unknown'].includes(state.status)) {
      this.#db.prepare("UPDATE approval_outbox SET status='cancelled' WHERE approval_key=? AND kind='deliver' AND status='pending'")
        .run(scopeKey);
    }
    if (change.outcome === 'changed') this.#audit(state, event, now);
    return state;
  }
  register(input: unknown, now: number): ApprovalState {
    const state = createApproval(input); validTime(now);
    return this.#tx(() => {
      const existing = this.#db.prepare('SELECT snapshot FROM approvals WHERE approval_key=?').get(key(state.request.scope));
      if (existing) {
        const saved = readState(existing.snapshot);
        if (JSON.stringify(saved.request) !== JSON.stringify(state.request)) throw new ApprovalStoreError('request_conflict');
        return saved;
      }
      this.#db.prepare('INSERT INTO approvals VALUES(?,?)').run(key(state.request.scope), JSON.stringify(state));
      this.#audit(state, 'registered', now);
      return this.#save(expireApproval(state, now), 'expired', now);
    });
  }
  respond(input: unknown, now: number): ApprovalState {
    const response = parseApprovalResponse(input); validTime(now);
    return this.#tx(() => this.#save(respondToApproval(this.#state(response.scope), response, now), 'response_received', now));
  }
  expire(scope: ApprovalScope, now: number): ApprovalState {
    validTime(now);
    return this.#tx(() => this.#save(expireApproval(this.#state(scope), now), 'expired', now));
  }
  closeInteraction(scope: ApprovalScope, now: number): ApprovalState {
    validTime(now);
    return this.#tx(() => this.#save(closeApproval(this.#state(scope)), 'closed', now));
  }
  outbox(scope: ApprovalScope): ApprovalOutboxEntry[] {
    this.#state(scope);
    return this.#db.prepare('SELECT effect_id,kind,status FROM approval_outbox WHERE approval_key=? ORDER BY rowid').all(key(scope))
      .map(row => ({ effectId: String(row.effect_id), kind: row.kind as ApprovalEffect['type'], status: row.status as OutboxStatus }));
  }
  history(scope: ApprovalScope): { event: string; occurredAt: number; state: ApprovalState }[] {
    this.#state(scope);
    return this.#db.prepare('SELECT event,occurred_at,snapshot FROM approval_journal WHERE approval_key=? ORDER BY id').all(key(scope))
      .map(row => ({ event: String(row.event), occurredAt: Number(row.occurred_at), state: readState(row.snapshot) }));
  }
  /** Recover the original receipt association for reconciliation, never for native replay. */
  inspectClaim(scope: ApprovalScope, effectId: string): ApprovalClaim | undefined {
    const state = this.#state(scope);
    const row = this.#db.prepare('SELECT kind,status,claim_token FROM approval_outbox WHERE approval_key=? AND effect_id=?')
      .get(key(scope), effectId);
    if (!row || !['claimed', 'unknown'].includes(String(row.status))) return undefined;
    if (typeof row.claim_token !== 'string') throw new ApprovalStoreError('invalid_claim');
    let effect: ApprovalEffect;
    if (row.kind === 'deliver' && state.response) effect = { type: 'deliver', response: state.response };
    else if (row.kind === 'stop') effect = { type: 'stop', reason: 'approval_timeout', request: state.request };
    else throw new ApprovalStoreError('invalid_claim');
    return Object.freeze({ effectId, claimToken: row.claim_token, effect: Object.freeze(effect) });
  }
  /** A claimed action is never automatically reclaimed, including after a crash before native send. */
  claim(scope: ApprovalScope, now: number): ApprovalClaim | undefined {
    validTime(now);
    return this.#tx(() => {
      let state = this.#save(expireApproval(this.#state(scope), now), 'expired', now);
      const row = this.#db.prepare("SELECT effect_id,kind FROM approval_outbox WHERE approval_key=? AND status='pending' ORDER BY rowid LIMIT 1").get(key(scope));
      if (!row) return undefined;
      const claimToken = randomUUID();
      let effect: ApprovalEffect;
      if (row.kind === 'deliver') {
        if (!state.response || state.status !== 'dispatching') throw new ApprovalStoreError('invalid_delivery_state');
        effect = { type: 'deliver', response: state.response };
        state = this.#save(recordApprovalDelivery(state, state.response.responseId, 'unknown', now), 'delivery_claimed', now);
      } else {
        if (row.kind !== 'stop' || state.status !== 'expired') throw new ApprovalStoreError('invalid_stop_state');
        effect = { type: 'stop', reason: 'approval_timeout', request: state.request };
        this.#audit(state, 'stop_claimed', now);
      }
      this.#db.prepare("UPDATE approval_outbox SET status='claimed',claim_token=? WHERE effect_id=?").run(claimToken, row.effect_id!);
      return Object.freeze({ effectId: String(row.effect_id), claimToken, effect: Object.freeze(effect) });
    });
  }
  /** Called only with actual Bridge evidence; receipt persistence failures must propagate, never trigger resend. */
  settle(scope: ApprovalScope, effectId: string, claimToken: string,
    evidence: DeliveryEvidence | 'stop_confirmed', now: number): ApprovalState {
    validTime(now);
    if (!['unknown', 'native_accepted', 'native_rejected', 'stop_confirmed'].includes(evidence)) throw new ApprovalStoreError('invalid_evidence');
    return this.#tx(() => {
      let state = this.#state(scope);
      const row = this.#db.prepare('SELECT kind,status,claim_token FROM approval_outbox WHERE approval_key=? AND effect_id=?').get(key(scope), effectId);
      if (!row || row.claim_token !== claimToken) throw new ApprovalStoreError('claim_mismatch');
      if ((row.kind === 'deliver' && evidence === 'stop_confirmed') ||
          (row.kind === 'stop' && !['stop_confirmed', 'unknown'].includes(evidence))) throw new ApprovalStoreError('invalid_evidence');
      if (row.status === 'done') return state;
      if (!['claimed', 'unknown'].includes(String(row.status))) throw new ApprovalStoreError('not_claimed');
      if (row.kind === 'deliver') {
        if (!state.response) throw new ApprovalStoreError('invalid_delivery_state');
        state = this.#save(recordApprovalDelivery(state, state.response.responseId, evidence as DeliveryEvidence, now), 'delivery_state', now);
      }
      this.#db.prepare('UPDATE approval_outbox SET status=? WHERE effect_id=?').run(evidence === 'unknown' ? 'unknown' : 'done', effectId);
      this.#audit(state, `receipt:${evidence}:${effectId}`, now);
      return state;
    });
  }
}
export interface ApprovalDeliveryPort {
  deliver(response: ApprovalResponse, effectId: string): Promise<DeliveryEvidence>;
  stop(request: ApprovalRequest, effectId: string): Promise<'stop_confirmed' | 'unknown'>;
}
/** The host must first validate current authorization and the exact live native request binding. */
export async function dispatchApproval(store: ApprovalStore, scope: ApprovalScope,
  port: ApprovalDeliveryPort, now: () => number): Promise<ApprovalClaim | undefined> {
  const claim = store.claim(scope, now());
  if (!claim) return undefined;
  let evidence: DeliveryEvidence | 'stop_confirmed';
  try {
    evidence = claim.effect.type === 'deliver'
      ? await port.deliver(claim.effect.response, claim.effectId)
      : await port.stop(claim.effect.request, claim.effectId);
  } catch { evidence = 'unknown'; }
  // Deliberately outside the send catch: commit failure after native success is not a send failure.
  store.settle(scope, claim.effectId, claim.claimToken, evidence, now());
  return claim;
}
