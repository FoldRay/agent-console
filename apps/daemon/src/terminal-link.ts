import { terminalImagePaste } from '@agent-console/adapters';
import { terminalImageReceiver } from './terminal-images.ts';
import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { WebSocket } from 'ws';
import { isTerminalAgentKind, parseTerminalControl, parseTerminalTargets, terminalInstance, TERMINAL_PROTOCOL, TERMINAL_FRAME_BYTES } from '@agent-console/contracts';
import type { ExecutionTarget, TerminalTarget, TerminalEvent } from '@agent-console/contracts';
import { agentFileIdentity, type AgentRegistration, type DaemonStore } from '@agent-console/local-runtime';
import type { ExecutionPublication } from './execution-publication.ts';
import type { PlatformPairing } from './platform-pairing.ts';

type LocalTarget = Omit<TerminalTarget, 'instances'|'historyCount'> & { personal: boolean; revision: number; target: ExecutionTarget };
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const helper = fileURLToPath(new URL('./terminal-pty.py', import.meta.url));

function terminalExecutable(entry: AgentRegistration, personal: boolean): string | undefined {
  try {
    const file = realpathSync(entry.nativeCommand.file);
    if (personal) {
      if (!statSync(file).isFile()) return;
      accessSync(file, constants.X_OK);
    } else if (file !== entry.probe.resolvedFile || agentFileIdentity(file) !== entry.probe.fingerprint) {
      return;
    }
    return file;
  } catch { return; }
}

function parseInventory(output: string, scope: LocalTarget[]) {
  const rows = JSON.parse(output);
  return parseTerminalTargets(scope.map(({id, workspaceId, registrationId, agentKind}) => {
    const row = rows[id];
    if (row?.historyCount === undefined) throw Error('terminal_inventory_incomplete');
    return {id, workspaceId, registrationId, agentKind, instances:row.instances, historyCount:row.historyCount};
  }));
}

export function startTerminalLink(directory: string, platform: PlatformPairing, publication: ExecutionPublication, store: DaemonStore) {
  const channels = new Map<string, { targetId: string; instance: string; input: Writable; control: Writable; image: ReturnType<typeof terminalImageReceiver>; detach(): void }>();
  let socket: WebSocket | undefined;
  let credentialKey = '', lastCatalog = '', retryAt = 0;
  let targets = new Map<string, LocalTarget>();
  const tmuxConfig = join(directory, 'terminal.tmux.conf');
  const socketName = 'fleet-' + digest([directory]).slice(0,24);

  function detach(id: string) {
    channels.get(id)?.detach();
    channels.delete(id);
  }
  function disconnect() {
    const ws = socket;
    socket = undefined;
    for (const id of channels.keys()) detach(id);
    ws?.terminate();
  }
  function send(frame: unknown) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 1024 * 1024) { disconnect(); return; }
    socket.send(JSON.stringify(frame));
  }
  let catalogPending = false;
  let inventory = new Map<string, TerminalTarget>();
  let nextInventoryAt=0;
  let lastSample = 0;
  let inventoryRequested = false;
  function advertise(force = true) {
    const ws = socket;
    if (ws?.readyState !== WebSocket.OPEN) return;
    if (catalogPending) { if (force) inventoryRequested = true; return; }
    inventoryRequested = false;
    catalogPending = true;
    const started = Math.floor(Date.now()/1000);
    const scope = [...targets.values()].filter(target => !target.unavailable);
    const child=execFile('python3', ['-I',helper,socketName,tmuxConfig,'catalog',String(lastSample)],
      {timeout:6000, maxBuffer:2*1024*1024}, (error, stdout) => {
        catalogPending = false;
        if (socket !== ws || ws.readyState !== WebSocket.OPEN) { if (inventoryRequested) advertise(); return; }
        let delay = 1500;
        if (!error) {
          try {
            const sample = parseInventory(stdout, scope);
            inventory = new Map(sample.map(target => [target.id, target]));
            if (!inventoryRequested) lastSample = started;
            if (!channels.size && sample.every(target => !target.instances.length)) delay = 30000;
          } catch {
            // Keep the last complete inventory and sample time for the next poll.
          }
        }
        nextInventoryAt = Date.now() + delay;
        const advertised = [...targets.values()].map(({id,workspaceId,registrationId,agentKind,unavailable}) => {
          const target = {id, workspaceId, registrationId, agentKind, instances:[]};
          return unavailable ? {...target, unavailable} : inventory.get(id) ?? target;
        });
        const content = JSON.stringify(advertised);
        if (content !== lastCatalog) {send({type:'catalog',targets:advertised});lastCatalog=content;}
        if (inventoryRequested) advertise();
      });
    child.stdin?.on('error',()=>{});
    child.stdin?.end(JSON.stringify(scope.map(target => target.id)));
  }
  let historyReads=0;
  function readHistory(ws:WebSocket,id:string,resource:LocalTarget,instance:string,before:string) {
    requireEntry(resource);
    if(historyReads>=8){send({type:'history',id,error:'terminal_busy'});return;}
    historyReads++;
    execFile('python3',['-I',helper,socketName,tmuxConfig,'history',resource.id,instance,before],
      {timeout:6000,maxBuffer:256*1024},(error,stdout)=>{
        historyReads--;
        if(socket!==ws)return;
        try{
          requireEntry(resource);
          if(error){send({type:'history',id,error:'terminal_history_unavailable'});return;}
          const result=JSON.parse(stdout);
          send(result===null?{type:'history',id,error:'not_found'}:{type:'history',id,result});
        } catch {send({type:'history',id,error:'terminal_denied'});}
      });
  }
  function requireEntry(resource: LocalTarget) {
    const grant = publication.requireTerminal(resource.registrationId, resource.revision, resource.target, resource.workspaceId, resource.personal);
    const entry=store.agents.get(resource.registrationId);
    const file = terminalExecutable(entry, resource.personal);
    if (!file || !isTerminalAgentKind(entry.agentKind) || resource.unavailable) throw Error('terminal_denied');
    return { entry, file, cwd:grant.roots.find(root => root.workspaceId === resource.workspaceId)!.directory };
  }
  function attach(id: string, resource: LocalTarget, create: boolean, instance: string) {
    const { entry, file, cwd } = requireEntry(resource);
    if ([...channels.values()].some(channel => channel.targetId === resource.id && channel.instance === instance) || channels.size >= 32) throw Error('terminal_busy');
    writeFileSync(tmuxConfig, 'set -gw remain-on-exit on\nset -g status off\nset -g prefix None\nset -g prefix2 None\nunbind-key -a -T root\nset -g update-environment ""\n', {mode:0o600});
    const child = spawn('python3', ['-I',helper,socketName,tmuxConfig,create?'create':'attach',resource.id,instance,cwd,file,...entry.nativeCommand.args],
      {stdio:['pipe','pipe','ignore','pipe','pipe']});
    const control = child.stdio[3] as Writable;
    const channel = { targetId:resource.id,instance,input:child.stdin!,control,image:terminalImageReceiver(directory, resource.id, instance),detach() { child.stdin!.destroy();control.destroy();child.kill(); } };
    channels.set(id,channel);
    const event = (payload: TerminalEvent) => { if (channels.get(id) === channel) send({id,...payload}); };
    child.stdin!.on('error',()=>{});control.on('error',()=>{});
    (child.stdio[4] as Readable).once('data',data=>{event({type:'ready',instance:data.toString(),imagePaste:true});advertise();});
    child.stdout!.on('data',(chunk: Buffer)=>event({type:'output',data:chunk.toString('base64')}));
    let failed = false;
    child.on('error',()=>{ failed = true; });
    child.on('close',code=>{
      event({type:'closed',reason:failed||code===2?'terminal_dependencies_missing':code===3||code===0?'terminal_ended':code===5?'terminal_offline':code===6?'terminal_limit':'terminal_start_failed'});
      if (channels.get(id) === channel) channels.delete(id);
      advertise();
    });
  }
  function tick() {
    try {
      const credential = platform.credential();
      if (!credential || Date.parse(credential.device.expiresAt) <= Date.now() || process.platform === 'win32') { disconnect();return; }
      const { device,origin } = credential;
      const target = {deviceId:device.id,origin,ownerSubject:device.ownerSubject,teamId:device.teamId};
      const key = digest([target,device.generation]);
      if (key !== credentialKey) { disconnect();credentialKey=key;retryAt=0; }
      const next = new Map<string,LocalTarget>();
      for (const grant of publication.terminalGrants(target)) {
        const entry = store.agents.get(grant.registrationId);
        if (!isTerminalAgentKind(entry.agentKind)) continue;
        const availability = terminalExecutable(entry,grant.personal) ? {} : {unavailable:'entry_changed' as const};
        for (const workspaceId of grant.workspaceIds) {
          const key = [target,grant.registrationId,grant.revision,workspaceId];
          const id = digest(grant.personal ? ['personal_terminal', ...key] : key);
          const item = {id,personal:grant.personal,agentKind:entry.agentKind,registrationId:grant.registrationId,workspaceId,revision:grant.revision,target,...availability};
          next.set(id,item);
        }
      }
      const targetsChanged=next.size!==targets.size || [...next].some(([id,t])=>!targets.has(id)||targets.get(id)?.unavailable!==t.unavailable);
      if(targetsChanged){nextInventoryAt=0;lastSample=0;}
      targets = next;
      for (const [id,channel] of channels) if (!next.has(channel.targetId) || next.get(channel.targetId)?.unavailable) {
        send({type:'closed',id,reason:'terminal_denied'});detach(id);
      }
      if (!targets.size) { disconnect();return; }
      if (!socket) {
        if (Date.now()<retryAt) return;
        const url = new URL('/terminal-device',origin);
        url.protocol = url.protocol==='https:'?'wss:':'ws:';
        const ws = new WebSocket(url,TERMINAL_PROTOCOL,{headers:{Authorization:'Bearer '+credential.secret},maxPayload:TERMINAL_FRAME_BYTES,handshakeTimeout:8000,perMessageDeflate:false});
        socket=ws;lastCatalog='';nextInventoryAt=0;lastSample=0;
        ws.on('open',tick);
        ws.on('error',()=>{});
        ws.on('close',()=>{if(socket===ws){disconnect();retryAt=Date.now()+2000;}});
        ws.on('message',raw=>{
          if(socket!==ws)return;
          try {
            const frame=JSON.parse(raw.toString());
            if(typeof frame.id!=='string'||!/^[-a-f0-9]{36}$/.test(frame.id))throw Error();
            const {id}=frame;
            if(frame.type==='detach'){detach(id);return;}
            const resource=targets.get(frame.type==='attach'||frame.type==='history'?frame.targetId:channels.get(id)?.targetId ?? '');
            if(!resource){send(frame.type==='history'?{id,type:'history',error:'terminal_denied'}:{id,type:'closed',reason:'terminal_denied'});return;}
            try {
              if(frame.type==='history'){
                if((frame.instance!==undefined&&!terminalInstance(frame.instance)) ||
                   (frame.before!==undefined&&!(Number.isSafeInteger(frame.before)&&frame.before>0))) throw Error();
                readHistory(ws,id,resource,frame.instance??'',frame.before?.toString()??'');return;
              }
              if(frame.type==='attach'){
                if(channels.has(id)||typeof frame.create!=='boolean'||!terminalInstance(frame.instance))throw Error();
                attach(id,resource,frame.create,frame.instance);return;
              }
              const {entry} = requireEntry(resource);
              const input=parseTerminalControl(frame),channel=channels.get(id)!;
              if (input.type==='image') {
                const error=channel.image(input,path=>{
                  if (!channel.input.writable || channel.input.writableLength>262144) throw Error('terminal_busy');
                  channel.input.write(terminalImagePaste(entry.agentKind, path));
                });
                send({id,type:'imageAck',error});
                return;
              }
              const pipe=input.type==='input'?channel.input:channel.control;
              if(pipe.writableLength>262144)throw Error();
              pipe.write(input.type==='input'?input.data:JSON.stringify(input)+'\n');
            } catch(error){if(frame.type==='history'){send({id,type:'history',error:'terminal_denied'});return;}send({id,type:'closed',reason:error instanceof Error&&error.message==='terminal_busy'?'terminal_busy':'terminal_denied'});detach(id);}
          } catch { disconnect(); }
        });
      }
      if(Date.now()>=nextInventoryAt || targetsChanged || !lastCatalog)advertise(targetsChanged);
    } catch {disconnect();retryAt=Date.now()+2000;}
  }
  const timer=setInterval(tick,1500);timer.unref();tick();
  return {
    status() {
      const connected = socket?.readyState === WebSocket.OPEN;
      const sent: TerminalTarget[] = connected && lastCatalog ? JSON.parse(lastCatalog) : [];
      return {connected, sent: sent.map(({registrationId,workspaceId,unavailable})=>({
        registrationId,workspaceId,...(unavailable && {unavailable}),
      }))};
    },
    close(){clearInterval(timer);disconnect();}
  };
}
