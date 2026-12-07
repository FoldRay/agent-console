import { createServer, createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, chmodSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HostControlError } from '@agent-console/contracts';
export interface LocalDescriptor { protocolVersion: 1; endpoint: string; token: string }
interface Request { id: string; operation: string; payload: object }
const maxReply = 2 * 1024 * 1024;
function frame(socket: Socket, limit: number, receive: (value: unknown) => void): void {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    try {
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (Buffer.byteLength(line) > limit) throw new Error();
        receive(JSON.parse(line));
        if (socket.destroyed || socket.writableEnded) return;
      }
      if (Buffer.byteLength(buffer) > limit) throw new Error();
    } catch { socket.destroy(); }
  });
}
/** Shared private transport; each caller supplies its own strict protocol and identity check. */
export async function createLocalChannel<R extends Request>(directory: string, options: {
  name: string; identity: object; maxRequest: number; parse: (value: unknown) => R;
  matches: (request: R) => boolean; handle: (request: R, connectionId: string) => unknown | Promise<unknown>;
  disconnected?: (connectionId: string) => void;
}) {
  const pending = new Set<Promise<void>>();
  const token = randomBytes(32).toString('hex'); const sockets = new Set<Socket>(); let closing = false;
  const socketDirectory = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'fleet-ipc-'));
  if (socketDirectory) chmodSync(socketDirectory, 0o700);
  const endpoint = socketDirectory ? join(socketDirectory, 'host.sock') : `\\\\.\\pipe\\fleet-${randomUUID()}`;
  const descriptorPath = join(directory, options.name + '.json'); let published = false;
  const server = createServer(socket => {
    if (sockets.size >= 16 || pending.size >= 16) { socket.destroy(); return; }
    sockets.add(socket); const connectionId = randomUUID(); let authenticated = false; let busy = false;
    socket.setTimeout(5000, () => socket.destroy()); socket.on('error', () => {});
    socket.on('close', () => { sockets.delete(socket); if (authenticated && !closing) options.disconnected?.(connectionId); });
    function reply(value: unknown): void {
      if (socket.destroyed || socket.writableEnded) return;
      const line = JSON.stringify(value) + '\n';
      if (Buffer.byteLength(line) + socket.writableLength > maxReply) { socket.destroy(); return; }
      socket.write(line);
    }
    frame(socket, options.maxRequest, value => {
      if (closing || busy || pending.size >= 16) { socket.destroy(); return; }
      let request: R;
      try { request = options.parse(value); }
      catch { socket.destroy(); return; }
      if (!options.matches(request)) { reply({ id: request.id, ok: false, error: 'scope_mismatch' }); socket.end(); return; }
      if (!authenticated) {
        if (request.operation !== 'hello' || !('token' in request.payload) || request.payload.token !== token) { reply({ id: request.id, ok: false, error: 'unauthorized' }); socket.end(); return; }
        authenticated = true; socket.setTimeout(30000); reply({ id: request.id, ok: true, result: { protocolVersion: 1, ...options.identity } }); return;
      }
      busy = true; socket.setTimeout(0);
      const work = (async () => {
        try {
          if (request.operation === 'hello') throw new HostControlError('already_authenticated');
          const result = await options.handle(request, connectionId);
          reply({ id: request.id, ok: true, result });
        } catch (error) {
          reply({ id: request.id, ok: false, error: error instanceof HostControlError ? error.message : 'control_failed' });
        } finally { busy = false; if(!socket.destroyed)socket.setTimeout(30000); }
      })();
      pending.add(work); void work.finally(() => pending.delete(work));
    });
  });
  const close = async () => {
    closing = true;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([...pending]);
    if (published) rmSync(descriptorPath, { force: true });
    if (socketDirectory) rmSync(socketDirectory, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
    if (socketDirectory) chmodSync(endpoint, 0o600);
    writeFileSync(descriptorPath, JSON.stringify({ protocolVersion: 1, ...options.identity, endpoint, token }), { mode: 0o600, flag: 'wx' }); published = true;
    return { close };
  } catch (error) { await close(); throw error; }
}

/** One bounded request at a time. Disconnect/timeout never retries a mutating command. */
export async function connectLocalControl<C>(descriptor: LocalDescriptor, options: {
  encode: (command: C, id: string) => Request; hello: C; maxRequest: number; timeoutMs?: number;
}) {
  const socket = createConnection(descriptor.endpoint);
  let pending: { id: string; resolve: (result: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined;
  socket.on('error', () => {});
  socket.on('close', () => { if (pending) { clearTimeout(pending.timer); pending.reject(new HostControlError('host_disconnected')); pending = undefined; } });
  frame(socket, maxReply, value => {
    const r = value as { id: string; ok: boolean; result?: unknown; error?: string };
    if (!r || !pending || r.id !== pending.id || typeof r.ok !== 'boolean') { socket.destroy(); return; }
    const p = pending; pending = undefined; clearTimeout(p.timer);
    if (r.ok) p.resolve(r.result); else p.reject(new HostControlError(typeof r.error === 'string' ? r.error : 'control_failed'));
  });
  const request = <T = unknown>(command: C): Promise<T> => {
    if (pending || socket.destroyed) return Promise.reject(new HostControlError('control_unavailable'));
    const message = options.encode(command, randomUUID());
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > options.maxRequest) return Promise.reject(new HostControlError('control_limit'));
    return new Promise<T>((resolve, reject) => {
      pending = { id: message.id, resolve: result => resolve(result as T), reject,
        timer: setTimeout(() => { socket.destroy(); }, options.timeoutMs ?? 5000) };
      socket.write(line);
    });
  };
  try { await request(options.hello); }
  catch (error) { socket.destroy(); throw error; }
  return { request, close: () => socket.destroy() };
}
