import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,lstatSync,chmodSync,openSync,closeSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {consoleScope,deviceId,deviceSecret,pairingCode} from '@agent-console/contracts';
import type {DeviceSummary} from '@agent-console/contracts';
export class PlatformPairingError extends Error {}
interface LocalPairing {
  origin:string; name:string; proof:string; credential:string; pairing:null|{id:string;code:string;expiresAt:string};
  device:DeviceSummary|null; rotation:null|{id:string;secret:string};
}
const secret=()=>randomBytes(32).toString('base64url');
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
export function platformOrigin(value:string,allowLoopback=false):string {
  try{const url=new URL(value);if(url.origin!==value||url.username||url.password||url.hash||url.search||(url.protocol!=='https:'&&!(allowLoopback&&url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname))))throw Error();return url.origin;}
  catch{throw new PlatformPairingError('invalid_platform_origin');}
}
function device(value:unknown):DeviceSummary {
  const v=value as DeviceSummary;
  if(!v||typeof v!=='object'||Object.keys(v).sort().join()!=='createdAt,expiresAt,generation,id,name,ownerSubject,platform,teamId'||!deviceId(v.id)||typeof v.teamId!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(v.teamId)||typeof v.ownerSubject!=='string'||!v.ownerSubject||v.ownerSubject.length>128||/[\x00-\x1f\x7f]/.test(v.ownerSubject)||typeof v.name!=='string'||v.name.length>80||!['darwin','win32','linux'].includes(v.platform)||!Number.isSafeInteger(v.generation)||v.generation<1||![v.createdAt,v.expiresAt].every(d=>typeof d==='string'&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString()===d))throw new PlatformPairingError('invalid_platform_response');
  return v;
}
/** Owns device secrets inside the daemon; CLI receives only safe pairing/status metadata. */
export class PlatformPairing {
  #db:DatabaseSync|undefined; readonly #request:typeof fetch; readonly #directory:string;
  #busy=false;#closed=false;#pending:Promise<unknown>|null=null;#timer:ReturnType<typeof setTimeout>|undefined;
  #controller:AbortController|null=null;#diagnostic:string|null=null;
  constructor(directory:string,request:typeof fetch=fetch){
    this.#directory=directory;this.#request=request;
    if(existsSync(join(directory,'platform-identity')))this.#open();
  }
  #open():DatabaseSync {
    if(this.#db)return this.#db;
    const privateDirectory=join(this.#directory,'platform-identity');
    try{mkdirSync(privateDirectory,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    if(!lstatSync(privateDirectory).isDirectory()||lstatSync(privateDirectory).isSymbolicLink())throw new PlatformPairingError('invalid_platform_storage');
    if(process.platform!=='win32')chmodSync(privateDirectory,0o700);
    else {
      if(!process.env.SystemRoot)throw new PlatformPairingError('invalid_platform_storage');
      const script="$ErrorActionPreference='Stop'; $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false); $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule); Set-Acl -LiteralPath $env:FLEET_IDENTITY_DIRECTORY -AclObject $acl";
      try{execFileSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env:{...process.env,FLEET_IDENTITY_DIRECTORY:privateDirectory},timeout:10000,stdio:'pipe',windowsHide:true});}catch{throw new PlatformPairingError('invalid_platform_storage');}
    }
    const path=join(privateDirectory,'identity.sqlite');
    try{closeSync(openSync(path,'wx',0o600));}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    if(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink())throw new PlatformPairingError('invalid_platform_storage');
    if(process.platform!=='win32')chmodSync(path,0o600);
    const db=new DatabaseSync(path);
    try{db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS platform_pairing(id INTEGER PRIMARY KEY CHECK(id=1),record TEXT NOT NULL);');}
    catch(error){db.close();throw error;}
    this.#db=db;return db;
  }
  #load():LocalPairing|null {const row=this.#db?.prepare('SELECT record FROM platform_pairing WHERE id=1').get();return row?JSON.parse(String(row.record)):null;}
  #save(value:LocalPairing){this.#open().prepare('INSERT INTO platform_pairing VALUES(1,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record').run(JSON.stringify(value));}
  async #exclusive<T>(work:()=>Promise<T>):Promise<T>{
    if(this.#closed)throw new PlatformPairingError('daemon_stopping');if(this.#busy)throw new PlatformPairingError('platform_busy');
    this.#busy=true;const pending=work();this.#pending=pending;
    try{return await pending;}finally{this.#busy=false;this.#pending=null;}
  }
  async #post(origin:string,path:string,body:unknown,token?:string):Promise<Record<string,unknown>>{
    const controller=new AbortController();this.#controller=controller;const timer=setTimeout(()=>controller.abort(),8000);
    try{
      const response=await this.#request(origin+path,{method:'POST',redirect:'manual',credentials:'omit',signal:controller.signal,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
      if(!response.ok){await response.body?.cancel();throw new PlatformPairingError([401,403,404].includes(response.status)?'platform_authorization_required':response.status===409?'platform_conflict':'platform_unavailable');}
      if(response.headers.get('content-type')?.split(';')[0]?.trim()!=='application/json')throw new PlatformPairingError('invalid_platform_response');
      const reader=response.body?.getReader();if(!reader)throw new PlatformPairingError('invalid_platform_response');
      let bytes=0,text='';const decoder=new TextDecoder('utf-8',{fatal:true});try{while(true){const r=await reader.read();if(r.done)break;bytes+=r.value.byteLength;if(bytes>16384)throw new PlatformPairingError('invalid_platform_response');text+=decoder.decode(r.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
      const value:unknown=JSON.parse(text);if(!value||typeof value!=='object'||Array.isArray(value))throw new PlatformPairingError('invalid_platform_response');return value as Record<string,unknown>;
    }catch(error){if(error instanceof PlatformPairingError)throw error;throw new PlatformPairingError('platform_unavailable');}
    finally{clearTimeout(timer);controller.abort();this.#controller=null;}
  }
  status(){const state=this.#load();return state?{state:state.device?'paired':state.pairing?'awaiting_confirmation':'starting',origin:state.origin,name:state.name,pairing:state.pairing,device:state.device,diagnostic:this.#diagnostic}:{state:'unpaired'};}
  async begin(input:{origin:string;name:string;allowLoopback:boolean}){
    return this.#exclusive(async()=>{
      const origin=platformOrigin(input.origin,input.allowLoopback);
      if(typeof input.name!=='string'||!input.name.trim()||input.name!==input.name.trim()||input.name.length>80||/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(input.name))throw new PlatformPairingError('invalid_platform_name');
      let state=this.#load();
      if(state?.device)throw new PlatformPairingError('platform_already_paired');
      if(state&&(state.origin!==origin||state.name!==input.name))throw new PlatformPairingError('platform_pairing_exists');
      if(!state){state={origin,name:input.name,proof:secret(),credential:secret(),pairing:null,device:null,rotation:null};this.#save(state);}
      if(state.pairing&&Date.parse(state.pairing.expiresAt)<=Date.now())throw new PlatformPairingError('platform_pairing_expired');
      const result=await this.#post(origin,'/device-pairing/start',{name:state.name,platform:process.platform,proofHash:hash(state.proof),credentialHash:hash(state.credential)});
      if(Object.keys(result).sort().join()!=='code,expiresAt,id,intervalMs'||!deviceId(result.id)||!pairingCode(result.code)||result.intervalMs!==5000||typeof result.expiresAt!=='string'||!Number.isFinite(Date.parse(result.expiresAt))||Date.parse(result.expiresAt)<=Date.now()||Date.parse(result.expiresAt)>Date.now()+600_000)throw new PlatformPairingError('invalid_platform_response');
      state.pairing={id:result.id,code:result.code,expiresAt:result.expiresAt};this.#save(state);this.#diagnostic=null;return this.status();
    });
  }
  async #approval(state: LocalPairing) {
    const result = await this.#post(state.origin,`/device-pairing/${state.pairing!.id}/poll`,{},state.proof);
    if (result.state === 'pending' && Object.keys(result).join() === 'state') return result;
    if (!['approved','active'].includes(String(result.state)) || Object.keys(result).sort().join() !== 'deviceId,ownerName,ownerSubject,state,teamId' ||
        typeof result.teamId !== 'string' || typeof result.ownerSubject !== 'string' || typeof result.ownerName !== 'string' ||
        result.ownerName.length > 254 || /[\x00-\x1f\x7f]/.test(result.ownerName) || result.deviceId !== null && !deviceId(result.deviceId)) throw new PlatformPairingError('invalid_platform_response');
    return result;
  }
  async inspect() {
    return this.#exclusive(async () => {
      const state = this.#load();
      if (!state?.pairing || state.device) return this.status();
      return {...this.status(),approval:await this.#approval(state)};
    });
  }
  async #activate(state: LocalPairing) {
    const expected = consoleScope;
    if (state.device) {
      if (state.device.teamId !== expected.teamId || state.device.ownerSubject !== expected.ownerSubject) throw new PlatformPairingError('pairing_owner_mismatch');
      return this.status();
    }
    const result = device(await this.#post(state.origin,`/device-pairing/${state.pairing!.id}/activate`,expected,state.proof));
    if (result.teamId !== expected.teamId || result.ownerSubject !== expected.ownerSubject || result.platform !== process.platform || result.name !== state.name) throw new PlatformPairingError('invalid_platform_response');
    state.device = result;
    this.#save(state);
    this.#diagnostic = null;
    return this.status();
  }
  // Older standalone clients can finish the same local pairing explicitly.
  async confirm(expected:{teamId:string;ownerSubject:string}) {
    if (expected.teamId !== consoleScope.teamId || expected.ownerSubject !== consoleScope.ownerSubject) throw new PlatformPairingError('pairing_owner_mismatch');
    return this.#exclusive(async () => {
      const state = this.#load();
      if (!state?.pairing) throw new PlatformPairingError('platform_pairing_required');
      return this.#activate(state);
    });
  }
  async renew(){return this.#exclusive(async()=>{
    const state=this.#load();if(!state?.device)throw new PlatformPairingError('platform_pairing_required');
    state.rotation??={id:randomUUID(),secret:secret()};this.#save(state);
    let result:DeviceSummary;
    try{result=device(await this.#post(state.origin,'/device-credentials/rotate',{rotationId:state.rotation.id,nextCredentialHash:hash(state.rotation.secret),generation:state.device.generation},state.credential));}
    catch(error){if(!(error instanceof PlatformPairingError)||error.message!=='platform_authorization_required')throw error;
      result=device(await this.#post(state.origin,'/device-credentials/status',{},state.rotation.secret));}
    if(result.id!==state.device.id||result.teamId!==state.device.teamId||result.ownerSubject!==state.device.ownerSubject||result.generation!==state.device.generation+1)throw new PlatformPairingError('invalid_platform_response');
    state.credential=state.rotation.secret;state.rotation=null;state.device=result;this.#save(state);this.#diagnostic=null;return this.status();
  });}
  start() {
    const tick = async () => {
      try {
        const state = this.#load();
        if (this.#busy || !state) return;
        if (state.device) {
          if (state.rotation || Date.parse(state.device.expiresAt)-Date.now() < 6*3600_000) await this.renew();
        } else if (state.pairing && Date.parse(state.pairing.expiresAt) > Date.now()) {
          await this.#exclusive(async () => {
            const approval = await this.#approval(state);
            if (approval.state === 'pending') return;
            if (approval.teamId !== consoleScope.teamId || approval.ownerSubject !== consoleScope.ownerSubject) throw new PlatformPairingError('pairing_owner_mismatch');
            await this.#activate(state);
          });
        }
      } catch (error) {
        this.#diagnostic = error instanceof PlatformPairingError ? error.message : 'platform_unavailable';
      } finally {
        if (!this.#closed) this.#timer = setTimeout(tick,5000);
      }
    };
    this.#timer = setTimeout(tick,1000);
  }
  async forget(){return this.#exclusive(async()=>{this.#db?.prepare('DELETE FROM platform_pairing').run();this.#diagnostic=null;return this.status();});}
  /** Internal daemon use only; never expose through local IPC or CLI. */
  credential(){const state=this.#load();if(!state?.device||!deviceSecret(state.credential))return null;return{origin:state.origin,secret:state.credential,device:state.device};}
  async close(){this.#closed=true;clearTimeout(this.#timer);this.#controller?.abort();await this.#pending?.catch(()=>{});this.#db?.close();}
}
