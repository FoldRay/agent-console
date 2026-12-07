import { parseHostScope } from './host-control.ts';
import type { HostScope } from './host-control.ts';
export interface LocalStartCommand {
  protocolVersion: 1; commandId: string; scope: HostScope; issuedAt: string; expiresAt: string;
}
export function parseLocalStartCommand(value: unknown): LocalStartCommand {
  const c = value as LocalStartCommand;
  const keys = ['protocolVersion', 'commandId', 'scope', 'issuedAt', 'expiresAt'];
  if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).length !== keys.length || keys.some(k => !Object.hasOwn(c, k)) ||
    c.protocolVersion !== 1 || typeof c.commandId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c.commandId)) throw new Error('invalid_start_command');
  for (const date of [c.issuedAt, c.expiresAt]) if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date) throw new Error('invalid_start_command');
  if (c.expiresAt <= c.issuedAt) throw new Error('invalid_start_command');
  return { protocolVersion: 1, commandId: c.commandId, scope: parseHostScope(c.scope), issuedAt: c.issuedAt, expiresAt: c.expiresAt };
}
