import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { parseTerminalControl, parseTerminalHistory, parseTerminalTargets, terminalInstance, TERMINAL_FRAME_BYTES, TERMINAL_PROTOCOL } from '@agent-console/contracts';
import type { DeviceSummary, TerminalTarget, TerminalHistoryPage, TerminalSnapshot } from '@agent-console/contracts';
import type { DevicePairingService } from './device-pairing.ts';
import { HttpError } from './http-error.ts';

interface Device { ws: WebSocket; secret: string; record: DeviceSummary; targets: TerminalTarget[] }
interface Admission { device: Device; targetId: string; create: boolean; instance: string; validate(req: IncomingMessage): void }
interface Attachment { admission: Admission; browser: WebSocket; request: IncomingMessage }
const send = (ws: WebSocket, frame: unknown) => {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 1024 * 1024) { ws.terminate();return; }
  ws.send(JSON.stringify(frame));
};

export function attachTerminalGateway(server: Server, pairing: DevicePairingService, origin: () => string) {
  const devices = new Map<string,Device>();
  const tickets = new Map<string,Admission & {expires: number}>();
  const channels = new Map<string,Attachment>();
  const wss = new WebSocketServer({noServer:true,maxPayload:2*1024*1024,perMessageDeflate:false,handleProtocols:()=>TERMINAL_PROTOCOL});
  type HistoryResult = TerminalHistoryPage|TerminalSnapshot;
  const reads = new Map<string,{device:Device;finish:(result:unknown,error?:string)=>void}>();
  const alive = new Set<WebSocket>();
  let stopped = false;

  function check(admission: Admission, req: IncomingMessage) {
    admission.validate(req);
    const d=admission.device;
    if (devices.get(d.record.id)!==d || !d.targets.some(target=>target.id===admission.targetId && !target.unavailable)) throw new HttpError(409,'terminal_offline');
    pairing.registry.authenticate(d.secret);
  }
  function closeChannel(id: string, reason: string) {
    const channel=channels.get(id);
    if(!channel)return;
    channels.delete(id);
    send(channel.admission.device.ws,{type:'detach',id});
    send(channel.browser,{type:'closed',reason});
    channel.browser.close(1000);
  }
  function dropDevice(device:Device,reason:string) {
    if(devices.get(device.record.id)===device)devices.delete(device.record.id);
    for(const [key,ticket] of tickets)if(ticket.device===device)tickets.delete(key);
    for(const [id,channel] of channels)if(channel.admission.device===device)closeChannel(id,reason);
    for(const read of reads.values())if(read.device===device)read.finish(null,reason);
  }
  function registerDevice(ws: WebSocket, secret: string, record: DeviceSummary) {
    const device: Device={ws,secret,record,targets:[]};
    devices.get(record.id)?.ws.terminate();
    devices.set(record.id,device);
    ws.on('close',()=>dropDevice(device,'terminal_offline'));
    ws.on('message',(raw,binary)=>{
      try {
        if(binary||devices.get(record.id)!==device)throw Error();
        pairing.registry.authenticate(secret);
        const frame=JSON.parse(raw.toString());
        if(frame.type==='catalog'){device.targets=parseTerminalTargets(frame.targets);return;}
        if(frame.type==='history'){
          const read=reads.get(frame.id);
          if(read?.device===device)read.finish(frame.result,frame.error);
          return;
        }
        const c=channels.get(frame.id);
        if(!c||c.admission.device!==device)return;
        try{check(c.admission,c.request);}catch{closeChannel(frame.id,'terminal_denied');return;}
        if(frame.type==='output' && typeof frame.data==='string' && frame.data.length<=TERMINAL_FRAME_BYTES){
          send(c.browser,{type:'output',data:frame.data});
        }else if(frame.type==='ready' && frame.instance===c.admission.instance){send(c.browser,{type:'ready',instance:frame.instance,...(frame.imagePaste===true?{imagePaste:true}:{})});}
        else if(frame.type==='imageAck' && (frame.error===undefined || ['invalid','limit','write'].includes(frame.error))){
          send(c.browser,{type:'imageAck',error:frame.error});
        }else if(frame.type==='closed'){
          const reasons=['terminal_offline','terminal_ended','terminal_dependencies_missing','terminal_busy','terminal_limit','terminal_denied','terminal_start_failed'];
          closeChannel(frame.id,reasons.includes(frame.reason)?frame.reason:'terminal_start_failed');
        }else throw Error();
      } catch { ws.terminate(); }
    });
  }
  function registerBrowser(browser: WebSocket, request: IncomingMessage, admission: Admission) {
    const id=randomUUID();
    const {device,targetId,create,instance}=admission;
    channels.set(id,{browser,request,admission});
    send(device.ws,{type:'attach',id,targetId,create,instance});
    browser.on('close',()=>closeChannel(id,'terminal_detached'));
    browser.on('message',(raw,binary)=>{
      try {
        if(!channels.has(id)||binary||raw.toString().length>TERMINAL_FRAME_BYTES)throw Error();
        check(admission,request);
        send(device.ws,{id,...parseTerminalControl(JSON.parse(raw.toString()))});
      } catch {closeChannel(id,'terminal_denied');}
    });
  }
  const upgrading = new Set<Duplex>();
  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if(req.url!=='/terminal-device' && req.url!=='/terminal')return;
    socket.on('error',()=>{});
    try {
      if(stopped||req.headers.host!==new URL(origin()).host || wss.clients.size>=512 || upgrading.size>=32)throw Error();
      upgrading.add(socket);
      let connected:(ws: WebSocket)=>void;
      const protocols=req.headers['sec-websocket-protocol']?.split(',').map(p=>p.trim());
      if(protocols?.[0]!==TERMINAL_PROTOCOL)throw Error();
      if(req.url==='/terminal-device'){
        const secret=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization??'')?.[1];
        if(!secret||protocols.length!==1||req.headers.origin||req.headers.cookie)throw Error();
        const record=await pairing.authenticate(secret);
        connected=ws=>registerDevice(ws,secret,record);
      }else{
        if(req.headers.origin!==origin()||protocols.length!==2)throw Error();
        const ticket=protocols[1]!,admission=tickets.get(ticket);
        if(!admission||admission.expires<=Date.now())throw Error();
        check(admission,req);
        tickets.delete(ticket);
        connected=ws=>registerBrowser(ws,req,admission);
      }
      if(stopped||socket.destroyed)return;
      wss.handleUpgrade(req,socket,head,ws=>{
        alive.add(ws);ws.on('pong',()=>alive.add(ws));ws.on('close',()=>alive.delete(ws));ws.on('error',()=>{});
        connected(ws);
      });
    }catch{if(!socket.destroyed)socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');}
    finally{upgrading.delete(socket);}
  }
  server.on('upgrade',upgrade);
  const timer=setInterval(()=>{
    for(const [key,ticket] of tickets)if(ticket.expires<=Date.now())tickets.delete(key);
    for(const ws of wss.clients){if(!alive.delete(ws))ws.terminate();else ws.ping();}
    for(const device of devices.values())void pairing.authenticate(device.secret).catch(()=>device.ws.terminate());
    for(const [id,c] of channels){try{check(c.admission,c.request);}catch{closeChannel(id,'terminal_denied');}}
  },10000);timer.unref();
  return {
    disconnect(id:string){
      const device=devices.get(id);
      if(device){dropDevice(device,'terminal_denied');device.ws.terminate();}
    },
    list(id: string){return devices.get(id)?.targets??[];},
    async history(id:string,targetId:string,instance:string|undefined,before:number|undefined,authorize:()=>void){
      const device=devices.get(id);
      const checkAccess=()=>{
        authorize();
        if(!device || devices.get(id)!==device)throw new HttpError(409,'terminal_offline');
        pairing.registry.authenticate(device.secret);
        const target=device.targets.find(t=>t.id===targetId);
        if(!target||target.unavailable)throw new HttpError(403,'terminal_denied');
        if(target.historyCount===undefined)throw new HttpError(409,'terminal_history_unavailable');
      };
      checkAccess();
      if(reads.size>=128)throw new HttpError(429,'terminal_busy');
      const requestId=randomUUID();
      const result=await new Promise<HistoryResult>((resolve,reject)=>{
        const timer=setTimeout(()=>finish(null,'terminal_offline'),8000);
        function finish(value:unknown,error?:string){
          clearTimeout(timer);reads.delete(requestId);
          try{
            if(error){
              const statuses:Record<string,number>={not_found:404,terminal_denied:403,terminal_busy:429,terminal_offline:409};
              throw new HttpError(statuses[error]??503,statuses[error]?error:'terminal_history_unavailable');
            }
            resolve(parseTerminalHistory(value,instance!==undefined));
          } catch(e){reject(e);}
        }
        reads.set(requestId,{device:device!,finish});
        send(device!.ws,{type:'history',id:requestId,targetId,instance,before});
      });
      checkAccess();
      return result;
    },
    ticket(id: string,targetId: string,create: boolean,instance:string|undefined,validate: Admission['validate']){
      const device=devices.get(id);
      if(!device)throw new HttpError(409,'terminal_offline');
      if(!device.targets.some(target=>target.id===targetId && !target.unavailable))throw new HttpError(403,'terminal_denied');
      if(tickets.size>=512)throw new HttpError(429,'terminal_busy');
      const ticket=randomBytes(32).toString('base64url');
      const assigned = create ? randomBytes(16).toString('hex') : instance;
      if (!terminalInstance(assigned)) throw new HttpError(400,'invalid_terminal_request');
      tickets.set(ticket,{device,targetId,create,instance:assigned,validate,expires:Date.now()+15000});
      return {ticket,instance:assigned};
    },
    close(){stopped=true;clearInterval(timer);server.off('upgrade',upgrade);for(const s of upgrading)s.destroy();for(const ws of wss.clients)ws.terminate();tickets.clear();wss.close();}
  };
}
