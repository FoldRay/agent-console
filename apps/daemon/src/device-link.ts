import WebSocket from 'ws';
import { DEVICE_LINK_MAX_BYTES, DEVICE_LINK_PROTOCOL, parseDeviceLinkServerFrame, parseDevicePresence } from '@agent-console/contracts';
import type { DevicePresence } from '@agent-console/contracts';

export type DeviceLinkPhase = 'connecting' | 'authenticated' | 'connected' | 'backoff' | 'auth_required' | 'protocol_blocked' | 'superseded' | 'stopped';
export type DeviceLinkStatus = { phase: DeviceLinkPhase; executionReady: false; reconciliation: 'pending'; epoch: string | null; retryInMs: number | null };
export type DeviceLinkOptions = {
  url: string; allowLoopbackPlaintext?: boolean;
  credential: (signal: AbortSignal) => Promise<string | null>;
  presence: () => DevicePresence;
  signal?: AbortSignal;
  connectTimeoutMs?: number; backoffBaseMs?: number; backoffMaxMs?: number; stableMs?: number;
};
type Outcome = 'retry' | 'auth_required' | 'protocol_blocked' | 'superseded' | 'stopped';

export function startDeviceLink(options: DeviceLinkOptions) {
  const url = new URL(options.url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback && options.allowLoopbackPlaintext)) || url.username || url.password || url.search || url.hash || url.pathname !== '/device-link') throw new Error('invalid_device_link_url');
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000, base = options.backoffBaseMs ?? 1_000;
  const max = options.backoffMaxMs ?? 30_000, stableMs = options.stableMs ?? 60_000;
  if (![connectTimeoutMs, base, max, stableMs].every(n => Number.isSafeInteger(n) && n >= 10 && n <= 600_000) || max < base) throw new Error('invalid_device_link_options');
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  let status: DeviceLinkStatus = { phase: 'connecting', executionReady: false, reconciliation: 'pending', epoch: null, retryInMs: null };
  function update(phase: DeviceLinkPhase, epoch: string | null = null, retryInMs: number | null = null) { status = { phase, epoch, retryInMs, executionReady: false, reconciliation: 'pending' }; }
  function session(): Promise<{ outcome: Outcome; connectedMs: number }> {
    return new Promise(resolve => {
      const attempt = new AbortController();
      let ws: WebSocket | undefined, finished = false, connectedAt: number | null = null;
      let deadline: ReturnType<typeof setTimeout> | undefined, heartbeat: ReturnType<typeof setTimeout> | undefined;
      let epoch: string | null = null, seq = 0, waiting = false, heartbeatMs = 0, timeoutMs = connectTimeoutMs;
      const stopped = () => finish('stopped');
      function finish(outcome: Outcome) {
        if (finished) return;
        finished = true; clearTimeout(deadline); clearTimeout(heartbeat);
        attempt.abort(); controller.signal.removeEventListener('abort', stopped);
        if (ws && ws.readyState !== WebSocket.CLOSED) ws.terminate();
        resolve({ outcome, connectedMs: connectedAt === null ? 0 : Date.now() - connectedAt });
      }
      function arm(ms: number) { clearTimeout(deadline); deadline = setTimeout(() => finish('retry'), ms); }
      function sendPresence() {
        if (finished || !ws || !epoch) return;
        try {
          const presence = parseDevicePresence(options.presence());
          waiting = true; seq += 1;
          ws.send(JSON.stringify({ type: 'presence', epoch, seq, presence }));
          arm(timeoutMs);
        } catch { finish('retry'); }
      }
      controller.signal.addEventListener('abort', stopped, { once: true });
      if (controller.signal.aborted) { stopped(); return; }
      arm(connectTimeoutMs);
      void Promise.resolve().then(() => options.credential(attempt.signal)).then(token => {
        if (finished) return;
        if (!token || !/^[\x21-\x7e]{1,4096}$/.test(token)) { finish('auth_required'); return; }
        ws = new WebSocket(url, DEVICE_LINK_PROTOCOL, {
          headers: { Authorization: `Bearer ${token}` }, followRedirects: false,
          handshakeTimeout: connectTimeoutMs, maxPayload: DEVICE_LINK_MAX_BYTES, perMessageDeflate: false,
        });
        ws.on('unexpected-response', (_request, response) => {
          response.resume();
          finish(response.statusCode === 401 || response.statusCode === 403 ? 'auth_required' : [301, 302, 307, 308, 404, 426].includes(response.statusCode ?? 0) ? 'protocol_blocked' : 'retry');
        });
        ws.on('error', () => finish('retry'));
        ws.on('close', code => finish(code === 4401 ? 'auth_required' : code === 4409 ? 'superseded' : code === 4400 || code === 1009 ? 'protocol_blocked' : 'retry'));
        ws.on('message', (data, binary) => {
          if (finished) return;
          try {
            if (binary) throw new Error();
            const frame = parseDeviceLinkServerFrame(JSON.parse(data.toString()));
            if (frame.type === 'welcome') {
              if (epoch) throw new Error();
              epoch = frame.epoch; heartbeatMs = frame.heartbeatMs; timeoutMs = frame.timeoutMs;
              update('authenticated', epoch); sendPresence();
            } else {
              if (!waiting || frame.epoch !== epoch || frame.seq !== seq) throw new Error();
              waiting = false; clearTimeout(deadline);
              connectedAt ??= Date.now(); update('connected', epoch);
              heartbeat = setTimeout(sendPresence, heartbeatMs);
            }
          } catch { finish('protocol_blocked'); }
        });
      }).catch(() => finish('retry'));
    });
  }
  async function run() {
    let failures = 0;
    try {
      while (!controller.signal.aborted) {
        update('connecting');
        const result = await session();
        if (controller.signal.aborted) break;
        if (result.outcome !== 'retry') { update(result.outcome); return; }
        failures = result.connectedMs >= stableMs ? 0 : Math.min(failures, 30);
        const cap = Math.min(max, base * 2 ** failures++);
        const delay = Math.ceil(cap / 2 + Math.random() * cap / 2);
        update('backoff', null, delay);
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, delay);
          controller.signal.addEventListener('abort', done, { once: true });
          if (controller.signal.aborted) done();
        });
      }
      update('stopped');
    } finally { options.signal?.removeEventListener('abort', abort); }
  }
  return { status: () => ({ ...status }), stop: abort, done: run() };
}
