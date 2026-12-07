/** Native request IDs and tool payloads stay inside the Bridge. */
export interface ApprovalScope {
  readonly hostInstanceId: string;
  readonly attemptId: string;
  readonly sessionBindingId: string;
  readonly interactionId: string;
}
export interface FileApprovalRequest {
  readonly protocolVersion: 1;
  readonly interactionKind: 'file_write';
  readonly scope: ApprovalScope;
  readonly revision: number;
  readonly expiresAt: string;
}
export interface CommandApprovalRequest extends Omit<FileApprovalRequest, 'interactionKind'> {
  readonly interactionKind: 'command_execution';
  readonly command: string;
  readonly cwd: string;
  readonly reason: string | null;
}
export type ApprovalRequest = FileApprovalRequest | CommandApprovalRequest;
export interface FileApprovalResponse {
  readonly protocolVersion: 1;
  readonly scope: ApprovalScope;
  readonly responseId: string;
  readonly expectedRevision: number;
  readonly decision: 'allow' | 'deny';
}
export type ApprovalResponse = FileApprovalResponse;
export class ApprovalValidationError extends Error {
  readonly code = 'invalid_approval';
  constructor(field: string) {
    super(`Invalid approval field: ${field}`);
    this.name = 'ApprovalValidationError';
  }
}
function object(value: unknown, keys: readonly string[], field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApprovalValidationError(field);
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key)) ||
      Object.keys(record).some(key => !keys.includes(key))) {
    throw new ApprovalValidationError(field);
  }
  return record;
}
function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new ApprovalValidationError(field);
  }
  return value;
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ApprovalValidationError('revision');
  }
  return value;
}
function version(value: unknown): 1 {
  if (value !== 1) throw new ApprovalValidationError('protocolVersion');
  return 1;
}
function scope(value: unknown): ApprovalScope {
  const r = object(value, ['hostInstanceId', 'attemptId', 'sessionBindingId', 'interactionId'], 'scope');
  return Object.freeze({
    hostInstanceId: id(r.hostInstanceId, 'hostInstanceId'), attemptId: id(r.attemptId, 'attemptId'),
    sessionBindingId: id(r.sessionBindingId, 'sessionBindingId'), interactionId: id(r.interactionId, 'interactionId'),
  });
}
function requestBase(r: Record<string, unknown>): Omit<FileApprovalRequest, 'interactionKind'> {
  if (typeof r.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.expiresAt) ||
      !Number.isFinite(Date.parse(r.expiresAt)) || new Date(r.expiresAt).toISOString() !== r.expiresAt) {
    throw new ApprovalValidationError('expiresAt');
  }
  return { protocolVersion: version(r.protocolVersion), scope: scope(r.scope), revision: revision(r.revision), expiresAt: r.expiresAt };
}
const requestKeys = ['protocolVersion', 'interactionKind', 'scope', 'revision', 'expiresAt'] as const;
/** Kept strict for callers that only implement file approval semantics. */
export function parseFileApprovalRequest(value: unknown): FileApprovalRequest {
  const r = object(value, requestKeys, 'request');
  if (r.interactionKind !== 'file_write') throw new ApprovalValidationError('interactionKind');
  return Object.freeze({ ...requestBase(r), interactionKind: 'file_write' });
}
function text(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || (multiline ? /[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f]/u : /[\u0000-\u001f\u007f-\u009f]/u).test(value) || /[\u202a-\u202e\u2066-\u2069]/u.test(value)) throw new ApprovalValidationError(field);
  return value;
}
/** Materials are immutable review data, never a command for the platform to execute. */
export function parseCommandApprovalRequest(value: unknown): CommandApprovalRequest {
  const r = object(value, [...requestKeys, 'command', 'cwd', 'reason'], 'request');
  if (r.interactionKind !== 'command_execution') throw new ApprovalValidationError('interactionKind');
  const command = text(r.command, 'command', 8192, true), cwd = text(r.cwd, 'cwd', 4096);
  // Protocol is OS-neutral; canonical path/grant checks belong to the local Bridge.
  if (!(cwd.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(cwd) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(cwd))) throw new ApprovalValidationError('cwd');
  const reason = r.reason === null ? null : text(r.reason, 'reason', 2048, true);
  return Object.freeze({ ...requestBase(r), interactionKind: 'command_execution', command, cwd, reason });
}
export function parseApprovalRequest(value: unknown): ApprovalRequest {
  return (value as { interactionKind?: unknown } | null)?.interactionKind === 'command_execution'
    ? parseCommandApprovalRequest(value) : parseFileApprovalRequest(value);
}
export function parseFileApprovalResponse(value: unknown): FileApprovalResponse {
  const r = object(value, ['protocolVersion', 'scope', 'responseId', 'expectedRevision', 'decision'], 'response');
  if (r.decision !== 'allow' && r.decision !== 'deny') throw new ApprovalValidationError('decision');
  return Object.freeze({ protocolVersion: version(r.protocolVersion), scope: scope(r.scope),
    responseId: id(r.responseId, 'responseId'), expectedRevision: revision(r.expectedRevision), decision: r.decision });
}
export const parseApprovalResponse = parseFileApprovalResponse;
export function sameApprovalScope(a: ApprovalScope, b: ApprovalScope): boolean {
  return a.hostInstanceId === b.hostInstanceId && a.attemptId === b.attemptId &&
    a.sessionBindingId === b.sessionBindingId && a.interactionId === b.interactionId;
}
