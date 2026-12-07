import { DEMO_MAX_BYTES } from '@agent-console/contracts';
import { ControlRejection } from '../control-inbox.ts';
import type { WorkerLease } from '../control-inbox.ts';
import type { EngineRpc, ExecutionDirectoryPort, ExecutionGatewayPort, ExecutionResource } from './ports.ts';

type Resource = ReturnType<ExecutionDirectoryPort['list']>[number];
type DeviceState = ReturnType<ExecutionGatewayPort['status']> & {deviceId: string};

/** Transports commands only; the daemon gateway remains the authoritative owner of device sockets. */
export class WorkerGatewayClient {
  readonly rpc: EngineRpc;
  readonly directory: ExecutionDirectoryPort;
  readonly gateway: ExecutionGatewayPort;
  private resources: Resource[] = [];
  private devices: DeviceState[] = [];
  private legacyOnline = false;
  private observedAt = 0;
  private readonly options: {url: string; credential: () => string; teamId: string; lease: Pick<WorkerLease,'owner'|'epoch'>};
  constructor(options: {url: string; credential: () => string; teamId: string; lease: Pick<WorkerLease,'owner'|'epoch'>}) {
    const url = new URL(options.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/worker' || url.search || url.hash || url.username || url.password) throw Error('invalid_worker_gateway_url');
    this.options = options;
    const fresh = () => Date.now() - this.observedAt < 5000;
    this.rpc = {online:()=>fresh()&&this.legacyOnline,call:input=>this.call('legacy.call',input)};
    this.directory = {
      get:(team,id):ExecutionResource|null=>team===options.teamId?structuredClone(this.resources.find(resource=>resource.id===id)??null):null,
      list:team=>team===options.teamId?structuredClone(this.resources):[],
    };
    this.gateway = {
      online:(team,device)=>this.gateway.status(team,device).online,
      status:(team,device)=>{
        if (team !== options.teamId || !fresh()) return {online:false,lifecycle:null};
        const state = this.devices.find(item=>item.deviceId===device);
        return state ? structuredClone(state) : {online:false,lifecycle:null};
      },
      call:(team,deviceId,request)=>{
        if (team !== options.teamId) return Promise.reject(Error('worker_team_mismatch'));
        return this.call('execution.call',{deviceId,request});
      },
    };
  }
  private async call(operation: string, payload: unknown): Promise<any> {
    const credential = this.options.credential();
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw Error('invalid_worker_credential');
    const body = JSON.stringify({teamId:this.options.teamId,lease:{owner:this.options.lease.owner,epoch:this.options.lease.epoch},operation,payload});
    if (Buffer.byteLength(body) > DEMO_MAX_BYTES) throw Error('worker_request_limit');
    let response: Response;
    try {
      response = await fetch(this.options.url,{method:'POST',headers:{Authorization:`Bearer ${credential}`,'Content-Type':'application/json'},body,redirect:'error',signal:AbortSignal.timeout(30000)});
    } catch { throw Error('worker_gateway_unavailable'); }
    const reader = response.body?.getReader();if (!reader) throw Error('worker_response_invalid');
    let length=0;const chunks: Uint8Array[]=[];
    try {
      for (;;) { const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>DEMO_MAX_BYTES)throw Error('worker_response_limit');chunks.push(value); }
    } catch(error) { await reader.cancel().catch(()=>{});throw error; }
    let result;
    try { result=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Error('worker_response_invalid'); }
    if (!result || typeof result.ok !== 'boolean') throw Error('worker_response_invalid');
    if (!result.ok) {
      const code=typeof result.error === 'string' && /^[a-z_]{1,80}$/.test(result.error) ? result.error : 'worker_gateway_unavailable';
      if (operation==='control.authorize' && result.rejected === true) throw new ControlRejection(code);
      throw Error(code);
    }
    if (!response.ok) throw Error('worker_response_invalid');
    return result.data;
  }
  async refresh() {
    try {
      const state=await this.call('snapshot',{});
      if (!state || typeof state.legacyOnline !== 'boolean' || !Array.isArray(state.resources) || !Array.isArray(state.devices)
        || state.resources.some((r:Resource)=>!r || r.teamId!==this.options.teamId || typeof r.id!=='string' || typeof r.deviceId!=='string')
        || state.devices.some((d:DeviceState)=>!d || typeof d.deviceId!=='string' || typeof d.online!=='boolean')) throw Error('worker_response_invalid');
      this.resources=state.resources;this.devices=state.devices;this.legacyOnline=state.legacyOnline;this.observedAt=Date.now();
    } catch(error) { this.devices=[];this.legacyOnline=false;this.observedAt=0;throw error; }
  }
  async authorize(controlId: string) {
    const result=await this.call('control.authorize',{id:controlId});
    if (result?.authorized !== true) throw Error('worker_authorization_invalid');
  }
}
