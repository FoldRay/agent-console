import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostControlError, parseHostControlRequest, parseHostScope, sameHostScope } from '@agent-console/contracts';
import type { HostScope, HostCommand, HostControlRequest } from '@agent-console/contracts';
import { createLocalChannel, connectLocalControl } from './local-channel.ts';
export interface HostDescriptor { protocolVersion: 1; scope: HostScope; endpoint: string; token: string }
export function readHostDescriptor(directory: string, scope: HostScope): HostDescriptor {
  const r = JSON.parse(readFileSync(join(directory, 'host-control.json'), 'utf8'));
  if (r.protocolVersion !== 1 || !sameHostScope(parseHostScope(r.scope), scope) || typeof r.endpoint !== 'string' ||
    typeof r.token !== 'string' || !/^[a-f0-9]{64}$/.test(r.token)) throw new HostControlError('invalid_host_descriptor');
  return r;
}
export function createHostChannel(directory: string, scope: HostScope,
  handle: (request: HostControlRequest, connectionId: string) => unknown, disconnected: (connectionId: string) => void) {
  return createLocalChannel(directory, { name: 'host-control', identity: { scope }, maxRequest: 16384,
    parse: parseHostControlRequest, matches: request => sameHostScope(request.scope, scope), handle, disconnected });
}
export function connectHostControl(descriptor: HostDescriptor, scope: HostScope) {
  return connectLocalControl<HostCommand>(descriptor, { maxRequest: 16384,
    encode: (command, id) => parseHostControlRequest({ protocolVersion: 1, id, scope, ...command }),
    hello: { operation: 'hello', payload: { token: descriptor.token } } });
}
