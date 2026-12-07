import {
  parseApprovalRequest, parseApprovalResponse, sameApprovalScope,
} from './approval.ts';
import type { ApprovalRequest, ApprovalResponse } from './approval.ts';

export type ApprovalStatus = 'pending' | 'dispatching' | 'delivery_unknown' |
  'applied' | 'rejected' | 'expired' | 'closed';
export interface ApprovalState {
  readonly request: ApprovalRequest;
  readonly status: ApprovalStatus;
  readonly response?: ApprovalResponse;
}
export type ApprovalEffect =
  | { readonly type: 'deliver'; readonly response: ApprovalResponse }
  | { readonly type: 'stop'; readonly reason: 'approval_timeout'; readonly request: ApprovalRequest };
export interface ApprovalTransition {
  readonly state: ApprovalState;
  readonly effects: readonly ApprovalEffect[];
  readonly outcome: 'changed' | 'duplicate' | 'ignored';
}
type ConflictCode = 'scope_mismatch' | 'revision_mismatch' | 'response_conflict' |
  'already_decided' | 'response_mismatch' | 'invalid_clock';
export class ApprovalConflictError extends Error {
  readonly code: ConflictCode;
  constructor(code: ConflictCode) {
    super(code);
    this.code = code;
    this.name = 'ApprovalConflictError';
  }
}
function transition(state: ApprovalState, effects: ApprovalEffect[] = [],
  outcome: ApprovalTransition['outcome'] = 'changed'): ApprovalTransition {
  return Object.freeze({ state: Object.freeze(state), effects: Object.freeze(effects.map(e => Object.freeze(e))), outcome });
}
function clock(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new ApprovalConflictError('invalid_clock');
}
export function createApproval(request: unknown): ApprovalState {
  return Object.freeze({ request: parseApprovalRequest(request), status: 'pending' });
}
export function expireApproval(state: ApprovalState, now: number): ApprovalTransition {
  clock(now);
  if (['pending', 'dispatching', 'delivery_unknown'].includes(state.status) &&
      now >= Date.parse(state.request.expiresAt)) {
    return transition({ ...state, status: 'expired' }, [{ type: 'stop', reason: 'approval_timeout', request: state.request }]);
  }
  return transition(state, [], 'ignored');
}
/** Persist state + effects atomically before dispatch. This function does not perform I/O. */
export function respondToApproval(state: ApprovalState, input: unknown, now: number): ApprovalTransition {
  const response = parseApprovalResponse(input);
  clock(now);
  if (!sameApprovalScope(state.request.scope, response.scope)) throw new ApprovalConflictError('scope_mismatch');
  if (state.response?.responseId === response.responseId) {
    if (state.response.decision !== response.decision || state.response.expectedRevision !== response.expectedRevision) {
      throw new ApprovalConflictError('response_conflict');
    }
    // A duplicate never reconstructs a native delivery, including after an uncertain send.
    return transition(state, [], 'duplicate');
  }
  if (response.expectedRevision !== state.request.revision) throw new ApprovalConflictError('revision_mismatch');
  if (state.status !== 'pending') throw new ApprovalConflictError('already_decided');
  const expiration = expireApproval(state, now);
  if (expiration.state.status === 'expired') return expiration;
  return transition({ ...state, status: 'dispatching', response }, [{ type: 'deliver', response }]);
}
/** Only use native_accepted with native evidence, never merely a successful pipe write. */
export function recordApprovalDelivery(state: ApprovalState, responseId: string,
  evidence: 'unknown' | 'native_accepted' | 'native_rejected', now: number): ApprovalTransition {
  if (!state.response || state.response.responseId !== responseId) throw new ApprovalConflictError('response_mismatch');
  const expiration = expireApproval(state, now);
  if (expiration.state.status === 'expired') return expiration;
  if (!['dispatching', 'delivery_unknown'].includes(state.status)) return transition(state, [], 'ignored');
  const status = evidence === 'native_accepted' ? 'applied' : evidence === 'native_rejected' ? 'rejected' : 'delivery_unknown';
  return transition({ ...state, status });
}
/** Caller has observed native request cleanup or confirmed execution stop. */
export function closeApproval(state: ApprovalState): ApprovalTransition {
  if (!['pending', 'dispatching', 'delivery_unknown'].includes(state.status)) return transition(state, [], 'ignored');
  return transition({ ...state, status: 'closed' });
}
