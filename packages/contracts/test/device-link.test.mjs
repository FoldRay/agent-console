import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDeviceLinkClientFrame, parseDeviceLinkServerFrame, parseDevicePresence } from '../src/device-link.ts';
test('device link frames reject extra fields, invalid sequence and impossible single-slot occupancy', () => {
  const frame = { type: 'presence', epoch: 'epoch', seq: 1, presence: { serviceDesired: 'running', active: 0, unknown: 1 } };
  assert.deepEqual(parseDeviceLinkClientFrame(frame), frame);
  for (const bad of [{ ...frame, tenantId: 'spoofed' }, { ...frame, seq: 0 }, { ...frame, presence: { ...frame.presence, active: 1 } }]) assert.throws(() => parseDeviceLinkClientFrame(bad));
  assert.throws(() => parseDevicePresence({ serviceDesired: 'running', active: 0, unknown: -1 }));
});
test('transport acknowledgements cannot advertise readiness or invalid heartbeat deadlines', () => {
  const frame = { type: 'welcome', epoch: 'epoch', heartbeatMs: 100, timeoutMs: 300, executionReady: false, reconciliation: 'pending' };
  assert.deepEqual(parseDeviceLinkServerFrame(frame), frame);
  for (const bad of [{ ...frame, executionReady: true }, { ...frame, reconciliation: 'complete' }, { ...frame, timeoutMs: 100 }, { ...frame, type: 'start' }]) assert.throws(() => parseDeviceLinkServerFrame(bad));
});
