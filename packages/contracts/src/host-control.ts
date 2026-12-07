import { parseFileApprovalRequest, parseFileApprovalResponse } from './approval.ts';
import type { ApprovalScope, FileApprovalResponse } from './approval.ts';
export type HostScope = Omit<ApprovalScope, 'interactionId'>;
export type HostCommand =
  | { operation: 'hello'; payload: { token: string } }
  | { operation: 'cancel'; payload: { generation: number; cancellationId: string } }
  | { operation: 'stop.observation'; payload: { generation: number; stopId: string } }
  | { operation: 'inspect'; payload: Record<string, never> }
  | { operation: 'events'; payload: { afterSeq: number; limit: number } }
  | { operation: 'events.window'; payload: { afterSeq: number; limit: number } }
  | { operation: 'approval'; payload: { interactionId: string } }
  | { operation: 'acquire'; payload: { expectedGeneration: number } }
  | { operation: 'respond'; payload: { generation: number; response: FileApprovalResponse } };
export type HostControlRequest = { protocolVersion: 1; id: string; scope: HostScope } & HostCommand;
export class HostControlError extends Error {}
function record(v: unknown, keys: string[]): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== keys.length || keys.some(k => !Object.hasOwn(v, k))) throw new HostControlError('invalid_request');
  return v as Record<string, unknown>;
}
function id(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)) throw new HostControlError('invalid_request');
  return v;
}
function integer(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new HostControlError('invalid_request');
  return v;
}
export function parseHostScope(value: unknown): HostScope {
  const r = record(value, ['hostInstanceId', 'attemptId', 'sessionBindingId']);
  return Object.freeze({ hostInstanceId: id(r.hostInstanceId), attemptId: id(r.attemptId), sessionBindingId: id(r.sessionBindingId) });
}
export function sameHostScope(a: HostScope, b: HostScope): boolean {
  return a.hostInstanceId === b.hostInstanceId && a.attemptId === b.attemptId && a.sessionBindingId === b.sessionBindingId;
}
export function parseHostControlRequest(value: unknown): HostControlRequest {
  const r = record(value, ['protocolVersion', 'id', 'scope', 'operation', 'payload']);
  if (r.protocolVersion !== 1) throw new HostControlError('invalid_request');
  const base = { protocolVersion: 1 as const, id: id(r.id), scope: parseHostScope(r.scope) };
  switch (r.operation) {
    case 'hello': {
      const p = record(r.payload, ['token']);
      if (typeof p.token !== 'string' || !/^[a-f0-9]{64}$/.test(p.token)) throw new HostControlError('invalid_request');
      return { ...base, operation: 'hello', payload: { token: p.token } };
    }
    case 'cancel': {
      const p = record(r.payload, ['generation', 'cancellationId']);
      return { ...base, operation: 'cancel', payload: { generation: integer(p.generation, 1), cancellationId: id(p.cancellationId) } };
    }
    case 'stop.observation': {
      const p=record(r.payload,['generation','stopId']);
      return {...base,operation:'stop.observation',payload:{generation:integer(p.generation,1),stopId:id(p.stopId)}};
    }
    case 'inspect': record(r.payload, []); return { ...base, operation: 'inspect', payload: {} };
    case 'events': {
      const p = record(r.payload, ['afterSeq', 'limit']);
      return { ...base, operation: 'events', payload: { afterSeq: integer(p.afterSeq), limit: integer(p.limit, 1, 64) } };
    }
    case 'events.window': {
      const p = record(r.payload, ['afterSeq', 'limit']);
      return { ...base, operation: 'events.window', payload: { afterSeq: integer(p.afterSeq,0,10000), limit: integer(p.limit,1,64) } };
    }
    case 'approval': {
      const p = record(r.payload, ['interactionId']);
      // Keep the same interaction identifier domain as the approval contract.
      parseFileApprovalRequest({ protocolVersion: 1, interactionKind: 'file_write', scope: { ...base.scope, interactionId: p.interactionId }, revision: 1, expiresAt: '2099-01-01T00:00:00.000Z' });
      return { ...base, operation: 'approval', payload: { interactionId: id(p.interactionId) } };
    }
    case 'acquire': {
      const p = record(r.payload, ['expectedGeneration']);
      return { ...base, operation: 'acquire', payload: { expectedGeneration: integer(p.expectedGeneration) } };
    }
    case 'respond': {
      const p = record(r.payload, ['generation', 'response']); const response = parseFileApprovalResponse(p.response);
      if (!sameHostScope(base.scope, response.scope)) throw new HostControlError('scope_mismatch');
      return { ...base, operation: 'respond', payload: { generation: integer(p.generation, 1), response } };
    }
    default: throw new HostControlError('unsupported_operation');
  }
}
