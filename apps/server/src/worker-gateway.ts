import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { DEMO_MAX_BYTES, parseDemoCall, parseExecutionRequest } from '@agent-console/contracts';
import { ControlRejection } from '@agent-console/orchestration';
import type { ControlInbox, ControlRequest, WorkerLease } from '@agent-console/orchestration';
import type { ExecutionDirectory } from './execution-directory.ts';
import type { ExecutionGateway } from './execution-gateway.ts';
import type { EngineRpc } from '@agent-console/orchestration/runtime/ports';

export interface WorkerGatewayContext {
  inbox: ControlInbox;
  rpc?: {online:EngineRpc['online'];call:(input:Parameters<EngineRpc['call']>[0], check:()=>void)=>Promise<unknown>};
  directory: ExecutionDirectory;
  gateway: ExecutionGateway;
  authorize: (request: ControlRequest) => Promise<void>;
}

/** Private local process channel, separate from browser and service account APIs. */
export async function startWorkerGateway(options: {
  port?: number; credential: string; context: (teamId: string) => WorkerGatewayContext | undefined;
}) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(options.credential)) throw Error('invalid_worker_credential');
  const expected = Buffer.from(`Bearer ${options.credential}`);
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      if (res.destroyed) return;
      const encoded = JSON.stringify(body);
      if (Buffer.byteLength(encoded) > DEMO_MAX_BYTES) {
        res.writeHead(502, {'Content-Type':'application/json','Cache-Control':'no-store'});
        res.end('{"ok":false,"error":"worker_response_limit"}');return;
      }
      res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});res.end(encoded);
    };
    try {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { send(401,{ok:false,error:'worker_unauthorized'});req.resume();return; }
      if (req.method !== 'POST' || req.url !== '/worker' || req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers['content-type'] !== 'application/json') throw Error('invalid_worker_request');
      let length = 0; const chunks: Buffer[] = [];
      for await (const chunk of req) { length += chunk.length; if (length > DEMO_MAX_BYTES) throw Error('worker_request_limit'); chunks.push(chunk); }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Error('invalid_worker_request'); }
      if (!input || Object.keys(input).sort().join() !== 'lease,operation,payload,teamId' || typeof input.teamId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.teamId)
        || !input.lease || Object.keys(input.lease).sort().join() !== 'epoch,owner' || typeof input.lease.owner !== 'string' || !/^[\w.-]{1,128}$/.test(input.lease.owner) || !Number.isSafeInteger(input.lease.epoch) || input.lease.epoch < 1
        || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) throw Error('invalid_worker_request');
      const context = options.context(input.teamId);
      if (!context) throw Error('worker_team_unavailable');
      const lease: WorkerLease = {...input.lease, expiresAt:0};
      const check = () => context.inbox.assertLease(lease);
      check();
      let data: unknown;
      if (input.operation === 'snapshot') {
        if (Object.keys(input.payload).length) throw Error('invalid_worker_request');
        const resources = context.directory.list(input.teamId);
        const devices = [...new Set(resources.map(resource=>resource.deviceId))].map(deviceId=>({deviceId,...context.gateway.status(input.teamId,deviceId)}));
        data = {legacyOnline:context.rpc?.online() ?? false,resources,devices};
      } else if (input.operation === 'legacy.call') {
        if (!context.rpc) throw Error('node_offline');
        data = await context.rpc.call(parseDemoCall(input.payload),check);
      } else if (input.operation === 'execution.call') {
        if (Object.keys(input.payload).sort().join() !== 'deviceId,request' || typeof input.payload.deviceId !== 'string') throw Error('invalid_worker_request');
        data = await context.gateway.call(input.teamId,input.payload.deviceId,parseExecutionRequest(input.payload.request),check);
      } else if (input.operation === 'control.authorize') {
        if (Object.keys(input.payload).join() !== 'id' || typeof input.payload.id !== 'string') throw Error('invalid_worker_request');
        const pending = context.inbox.pending(input.payload.id);
        if (!pending || pending.teamId !== input.teamId) throw Error('control_not_found');
        await context.authorize(pending); data = {authorized:true};
      } else throw Error('invalid_worker_operation');
      check();send(200,{ok:true,data:data ?? null});
    } catch (error) {
      const code = error instanceof Error && /^[a-z_]{1,80}$/.test(error.message) ? error.message : 'worker_request_failed';
      send(code === 'worker_lease_lost' ? 409 : 400,{ok:false,error:code,rejected:error instanceof ControlRejection});
    }
  });
  server.requestTimeout = 10000;server.headersTimeout = 5000;
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(options.port ?? 0,'127.0.0.1',resolve);});
  return {
    url:`http://127.0.0.1:${(server.address() as {port:number}).port}/worker`,
    close:()=>new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();}),
  };
}
