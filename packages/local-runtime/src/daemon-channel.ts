import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HostControlError, parseDaemonControlRequest } from '@agent-console/contracts';
import type { DaemonCommand, DaemonControlRequest } from '@agent-console/contracts';
import { createLocalChannel, connectLocalControl } from './local-channel.ts';
export interface DaemonDescriptor { protocolVersion: 1; daemonInstanceId: string; endpoint: string; token: string; workspaceList?: true; personalTerminal?: true }
const maxRequest = 1024 * 1024;
export function readDaemonDescriptor(directory: string): DaemonDescriptor {
  const r = JSON.parse(readFileSync(join(directory, 'daemon-control.json'), 'utf8'));
  if (r.protocolVersion !== 1 || typeof r.endpoint !== 'string' || !r.endpoint) throw new HostControlError('invalid_daemon_descriptor');
  parseDaemonControlRequest({ protocolVersion: 1, id: 'validate', daemonInstanceId: r.daemonInstanceId, operation: 'hello', payload: { token: r.token } });
  return { protocolVersion: 1, daemonInstanceId: r.daemonInstanceId, endpoint: r.endpoint, token: r.token,
    ...(r.workspaceList === true ? { workspaceList: true } : {}),
    ...(r.personalTerminal === true ? { personalTerminal: true } : {}) };
}
/** Caller must hold the daemon configuration lock for the entire channel lifetime. */
export function createDaemonChannel(directory: string, handle: (request: DaemonControlRequest) => unknown | Promise<unknown>) {
  const daemonInstanceId = randomUUID();
  // A crash can leave this file behind. Never follow or delete the old endpoint path.
  rmSync(join(directory, 'daemon-control.json'), { force: true });
  return createLocalChannel(directory, { name: 'daemon-control', identity: { daemonInstanceId, workspaceList: true, personalTerminal: true }, maxRequest,
    parse: parseDaemonControlRequest, matches: r => r.daemonInstanceId === daemonInstanceId, handle: request => handle(request) });
}
export function connectDaemonControl(descriptor: DaemonDescriptor, timeoutMs = 15000) {
  return connectLocalControl<DaemonCommand>(descriptor, { maxRequest, timeoutMs,
    encode: (command, id) => parseDaemonControlRequest({ protocolVersion: 1, id, daemonInstanceId: descriptor.daemonInstanceId, ...command }),
    hello: { operation: 'hello', payload: { token: descriptor.token } } });
}
