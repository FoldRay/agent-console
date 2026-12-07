import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeviceSummary } from '@agent-console/contracts';
import { deviceId, deviceSecret } from '@agent-console/contracts';
import { DeviceRegistry, DeviceRegistryError } from './device-registry.ts';
import type { DeviceOwner } from './device-registry.ts';

function record(value: unknown, keys: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== keys) throw new DeviceRegistryError(400,'invalid_pairing');
  return value as Record<string,unknown>;
}
function bearer(req: IncomingMessage): string {
  const value = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!value) throw new DeviceRegistryError(401,'device_credential_rejected');
  return value;
}
/** Independent device channel; no execution RPC or browser session is accepted here. */
export class DevicePairingService {
  readonly registry: DeviceRegistry;
  readonly #rates = new Map<string,{until: number; count: number}>();
  constructor(registry: DeviceRegistry) { this.registry = registry; }
  #rate(key: string, max: number, interval = 60_000) {
    const now = Date.now();
    for (const [k,v] of this.#rates) if (v.until <= now) this.#rates.delete(k);
    const row = this.#rates.get(key) ?? {until:now+interval,count:0};
    if (row.count >= max || !this.#rates.has(key) && this.#rates.size >= 2000) throw new DeviceRegistryError(429,'device_request_limit');
    row.count++; this.#rates.set(key,row);
  }
  async authenticate(secret: string): Promise<DeviceSummary> { return this.registry.authenticate(secret); }
  preview(subject: string, body: unknown) {
    this.#rate('preview:'+subject,20);
    const input=record(body,'code');
    return this.registry.preview(String(input.code));
  }
  approve(owner: DeviceOwner, body: unknown) {
    this.#rate('approve:'+owner.subject,20);
    const input=record(body,'code,id');
    return this.registry.approve(String(input.id),String(input.code),owner);
  }
  async handleNative(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith('/device-pairing/') && !['/device-credentials/rotate','/device-credentials/status'].includes(url.pathname)) return false;
    // The workbench approves codes through its same-origin API. This native channel takes device credentials.
    if (req.headers.origin || req.headers.cookie) throw new DeviceRegistryError(403,'device_browser_forbidden');
    if (req.method !== 'POST' || url.search || !req.headers['content-type']?.startsWith('application/json')) throw new DeviceRegistryError(400,'invalid_pairing');
    const remote = req.socket?.remoteAddress ?? 'local';
    this.#rate('native-global:'+remote,1000);
    const chunks: Buffer[]=[]; let bytes=0;
    for await (const chunk of req) { bytes+=chunk.length; if(bytes>4096)throw new DeviceRegistryError(413,'request_too_large');chunks.push(chunk); }
    let body:unknown;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new DeviceRegistryError(400,'invalid_pairing');}
    let result: unknown;
    if(url.pathname==='/device-pairing/start'){
      this.#rate('start:'+remote,100); result=this.registry.start(body);
    }else if(url.pathname==='/device-credentials/status'){
      record(body,'');result=await this.authenticate(bearer(req));
    }else if(url.pathname==='/device-credentials/rotate'){
      const input=record(body,'generation,nextCredentialHash,rotationId');
      result=this.registry.rotate(bearer(req),{rotationId:String(input.rotationId),nextCredentialHash:String(input.nextCredentialHash),generation:input.generation as number});
    }else{
      const match=/^\/device-pairing\/([^/]+)\/(poll|activate)$/.exec(url.pathname);
      if(!match||!deviceId(match[1]))throw new DeviceRegistryError(404,'not_found');
      const id=match[1]!,proof=bearer(req);
      if(!deviceSecret(proof))throw new DeviceRegistryError(401,'pairing_proof_rejected');
      this.#rate('pair:'+id,30);
      if(match[2]==='poll'){record(body,'');result=this.registry.poll(id,proof);}
      else {const input=record(body,'ownerSubject,teamId');if(typeof input.teamId!=='string'||typeof input.ownerSubject!=='string')throw new DeviceRegistryError(400,'invalid_pairing');result=this.registry.activate(id,proof,{teamId:input.teamId,ownerSubject:input.ownerSubject});}
    }
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(result));return true;
  }
}
