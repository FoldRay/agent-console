// Test-only identity. Not a development or production server entry point.
import { createServer } from 'node:http';
import { attachDeviceGateway } from '../../src/device-gateway.ts';
const server = createServer();
const gateway = attachDeviceGateway(server, {
  authorize: async token => token === 'integration-test-only' ? { tenantId: 'team', deviceId: 'device', expiresAt: Date.now() + 60_000 } : null,
  heartbeatMs: 30, timeoutMs: 2000,
});
server.listen(0, '127.0.0.1', () => process.send({ url: `ws://127.0.0.1:${server.address().port}/device-link` }));
process.on('message', message => {
  if (message === 'inspect') process.send(gateway.snapshot());
  if (message === 'stop') void gateway.close().then(() => server.close(() => process.disconnect()));
});
