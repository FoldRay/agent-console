export const DEVICE_LINK_PROTOCOL = 'fleet-device-link.v1';
export const DEVICE_LINK_MAX_BYTES = 16_384;
export type DevicePresence = { serviceDesired: 'running' | 'stopped'; active: number; unknown: number };
export type DeviceLinkClientFrame = { type: 'presence'; epoch: string; seq: number; presence: DevicePresence };
export type DeviceLinkServerFrame =
  | { type: 'welcome'; epoch: string; heartbeatMs: number; timeoutMs: number; executionReady: false; reconciliation: 'pending' }
  | { type: 'ack'; epoch: string; seq: number; executionReady: false; reconciliation: 'pending' };
export class DeviceLinkProtocolError extends Error {
  constructor() { super('invalid_device_link_frame'); }
}
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) throw new DeviceLinkProtocolError();
  return value as Record<string, unknown>;
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new DeviceLinkProtocolError();
  return value;
}
export function deviceLinkId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new DeviceLinkProtocolError();
  return value;
}
export function parseDevicePresence(value: unknown): DevicePresence {
  const p = record(value, ['serviceDesired', 'active', 'unknown']);
  if (p.serviceDesired !== 'running' && p.serviceDesired !== 'stopped') throw new DeviceLinkProtocolError();
  const active = integer(p.active, 0, 1), unknown = integer(p.unknown, 0, 1);
  if (active + unknown > 1) throw new DeviceLinkProtocolError();
  return { serviceDesired: p.serviceDesired, active, unknown };
}
export function parseDeviceLinkClientFrame(value: unknown): DeviceLinkClientFrame {
  const r = record(value, ['type', 'epoch', 'seq', 'presence']);
  if (r.type !== 'presence') throw new DeviceLinkProtocolError();
  return { type: 'presence', epoch: deviceLinkId(r.epoch), seq: integer(r.seq, 1), presence: parseDevicePresence(r.presence) };
}
export function parseDeviceLinkServerFrame(value: unknown): DeviceLinkServerFrame {
  const type = (value as { type?: unknown } | null)?.type;
  const r = record(value, type === 'welcome' ? ['type', 'epoch', 'heartbeatMs', 'timeoutMs', 'executionReady', 'reconciliation'] : ['type', 'epoch', 'seq', 'executionReady', 'reconciliation']);
  if (r.executionReady !== false || r.reconciliation !== 'pending') throw new DeviceLinkProtocolError();
  const base = { epoch: deviceLinkId(r.epoch), executionReady: false as const, reconciliation: 'pending' as const };
  if (type === 'welcome') {
    const heartbeatMs = integer(r.heartbeatMs, 10, 300_000), timeoutMs = integer(r.timeoutMs, 20, 600_000);
    if (timeoutMs <= heartbeatMs) throw new DeviceLinkProtocolError();
    return { ...base, type, heartbeatMs, timeoutMs };
  }
  if (type === 'ack') return { ...base, type, seq: integer(r.seq, 1) };
  throw new DeviceLinkProtocolError();
}
