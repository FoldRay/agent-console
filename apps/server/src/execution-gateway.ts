import { randomUUID } from 'node:crypto';
import type { Server, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { EXECUTION_PROTOCOL, EXECUTION_MAX_BYTES, parseExecutionClientFrame, parseExecutionRequest } from '@agent-console/contracts';
import type { DeviceSummary, ExecutionCatalog, ExecutionRequest } from '@agent-console/contracts';
import type { DevicePairingService } from './device-pairing.ts';
import type { ExecutionDirectory } from './execution-directory.ts';

interface Pending { id: string; resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
interface Connection { ws: WebSocket; device: DeviceSummary; secret: string; epoch: string; seq: number; at: number; catalog: ExecutionCatalog | null; pending?: Pending; tail: Promise<unknown>; queued: number }
export function attachExecutionGateway(server: Server, pairing: DevicePairingService, directory: ExecutionDirectory, origin: () => string, timeoutMs = 25000) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: EXECUTION_MAX_BYTES, perMessageDeflate: false });
  const live = new Map<string, Connection>(), handshakes = new Set<Duplex>();
  let stopped = false;
  const current = (c: Connection) => !stopped && live.get(c.device.id) === c && c.ws.readyState === WebSocket.OPEN;
  const ready = (c: Connection) => current(c) && !!c.catalog && Date.now() - c.at <= 20000;
  const lose = (c: Connection) => {
    if (live.get(c.device.id) === c) live.delete(c.device.id);
    if (c.pending) { clearTimeout(c.pending.timer); c.pending.reject(new Error('execution_disconnected')); delete c.pending; }
  };
  async function authorize(c: Connection) {
    const device = await pairing.authenticate(c.secret);
    if (!current(c) || device.id !== c.device.id || device.teamId !== c.device.teamId || device.generation !== c.device.generation) throw new Error('execution_disconnected');
    return device;
  }
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (req.url !== '/execution-link') return;
    socket.once('error',()=>{});
    let rejected = false;
    const reject = (status: number) => {
      rejected = true;
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 503 ? 'Service Unavailable' : 'Bad Request'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const secret = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (stopped || handshakes.size >= 32 || wss.clients.size >= 256) { reject(503); return; }
    if (!secret) { reject(401); return; }
    if (req.headers.origin || req.headers.cookie || req.headers.host !== new URL(origin()).host || req.headers['sec-websocket-protocol'] !== EXECUTION_PROTOCOL) { reject(400); return; }
    handshakes.add(socket);
    const timer = setTimeout(()=>{ rejected = true; socket.destroy(); },8000);
    void pairing.authenticate(secret).then(device => {
      if (stopped || rejected || socket.destroyed) return;
      wss.handleUpgrade(req,socket,head,ws => {
        const old = live.get(device.id); if (old) { lose(old); old.ws.terminate(); }
        const c: Connection = { ws, device, secret, epoch: randomUUID(), seq: 0, at: Date.now(), catalog: null, tail: Promise.resolve(), queued: 0 };
        live.set(device.id,c);
        let incoming = Promise.resolve(), count = 0, frames = 0, windowStart = Date.now();
        ws.on('error',()=>{}); ws.on('close',()=>lose(c));
        ws.on('message',(data,binary) => {
          if (Date.now()-windowStart >= 1000) { windowStart = Date.now(); frames = 0; }
          if (binary || !current(c) || ++count > 64 || ++frames > 80) { ws.close(1008,'execution_frame_rejected'); return; }
          incoming = incoming.then(async()=>{
            await authorize(c);
            const frame = parseExecutionClientFrame(JSON.parse(data.toString()));
            if (frame.epoch !== c.epoch) throw new Error('execution_epoch_mismatch');
            if (frame.type === 'catalog') {
              if (frame.seq !== c.seq + 1) throw new Error('execution_sequence_mismatch');
              directory.apply(c.device,{agents:frame.agents,lifecycle:frame.lifecycle,...(frame.capabilities?{capabilities:frame.capabilities}:{})});
              c.catalog = { agents: frame.agents, lifecycle: frame.lifecycle, ...(frame.capabilities?{capabilities:frame.capabilities}:{}) }; c.seq = frame.seq; c.at = Date.now();
              ws.send(JSON.stringify({type:'ack',epoch:c.epoch,seq:c.seq}));
            } else {
              if (!c.catalog || !c.pending || frame.id !== c.pending.id) throw new Error('execution_reply_mismatch');
              const pending = c.pending; delete c.pending; clearTimeout(pending.timer);
              if (frame.ok) pending.resolve(frame.data); else pending.reject(new Error(frame.error));
            }
          }).catch(error=>{lose(c);ws.close(error?.status === 503 ? 1013 : error?.status === 401 || error?.status === 403 ? 4401 : 1008,'execution_rejected');}).finally(()=>{count--;});
        });
        ws.send(JSON.stringify({type:'welcome',epoch:c.epoch}));
      });
    }).catch(error=>reject(error?.status === 401 ? 401 : error?.status === 403 ? 403 : 503)).finally(()=>{clearTimeout(timer);handshakes.delete(socket);});
  };
  server.on('upgrade',onUpgrade);
  const sweep = setInterval(()=>{for(const c of live.values())if(Date.now()-c.at>20000){lose(c);c.ws.terminate();}},1000);sweep.unref();
  return {
    online(teamId: string, deviceId: string) { const c = live.get(deviceId); return !!c && c.device.teamId === teamId && ready(c); },
    status(teamId: string, deviceId: string) {
      const c = live.get(deviceId);
      if (!c || c.device.teamId !== teamId || !ready(c)) return {online:false,lifecycle:null};
      return {online:true,lifecycle:c.catalog!.lifecycle,capabilities:c.catalog!.capabilities};
    },
    call(teamId: string, deviceId: string, input: ExecutionRequest, assertWorkerLease?: () => void): Promise<any> {
      let request: ExecutionRequest;
      try { assertWorkerLease?.(); } catch (error) { return Promise.reject(error); }
      try { request = parseExecutionRequest(JSON.parse(JSON.stringify(input))); } catch { return Promise.reject(new Error('invalid_execution_request')); }
      const c = live.get(deviceId);
      if (!c || c.device.teamId !== teamId || !ready(c)) return Promise.reject(new Error('execution_offline'));
      if (c.queued >= 64) return Promise.reject(new Error('execution_queue_full'));
      c.queued++;
      const operation = c.tail.catch(()=>{}).then(async()=>{
        try { await authorize(c); } catch (error) { lose(c);c.ws.terminate();throw error; }
        assertWorkerLease?.();
        if (!ready(c)) throw new Error('execution_offline');
        if(Object.hasOwn(request.selection,'toolProfile')&&c.catalog?.capabilities?.toolProfiles!==1)throw new Error('execution_tool_profile_unsupported');
        const id = randomUUID(), frame = JSON.stringify({type:'call',epoch:c.epoch,id,request});
        if (Buffer.byteLength(frame)>EXECUTION_MAX_BYTES) throw new Error('execution_request_limit');
        return new Promise((resolve,reject)=>{
          const timer = setTimeout(()=>{lose(c);c.ws.terminate();},timeoutMs);
          c.pending = {id,resolve,reject,timer};
          c.ws.send(frame,error=>{if(error){lose(c);c.ws.terminate();}});
        });
      }).finally(()=>{c.queued--;});
      c.tail = operation;
      return operation;
    },
    disconnect(deviceId: string) { const c = live.get(deviceId); if(c){lose(c);c.ws.terminate();} },
    async close() {
      stopped = true; clearInterval(sweep); server.off('upgrade',onUpgrade);
      for(const socket of handshakes)socket.destroy();
      for(const c of [...live.values()]){lose(c);c.ws.terminate();}
      await new Promise<void>(resolve=>wss.close(()=>resolve()));
    }
  };
}
export type ExecutionGateway = ReturnType<typeof attachExecutionGateway>;
