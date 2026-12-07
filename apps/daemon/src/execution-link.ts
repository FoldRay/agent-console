import {WebSocket} from 'ws';
import {EXECUTION_PROTOCOL,EXECUTION_MAX_BYTES,EXECUTION_ACK_FRESH_MS,parseExecutionServerFrame,parseExecutionCatalog,HostControlError} from '@agent-console/contracts';
import type {ExecutionCatalog,ExecutionTarget,ExecutionClientFrame} from '@agent-console/contracts';
import {ExecutionGrantError} from '@agent-console/local-runtime';
import type {PlatformPairing} from './platform-pairing.ts';
import type {ExecutionPublication} from './execution-publication.ts';
import type {RemoteExecution} from './remote-execution.ts';
export class ExecutionLink {
  private platform:Pick<PlatformPairing,'credential'>;private publication:ExecutionPublication;private executor:RemoteExecution;
  private lifecycle:()=>ExecutionCatalog['lifecycle'];private timer:ReturnType<typeof setInterval>|undefined;private ws:WebSocket|undefined;
  private key='';private epoch='';private seq=0;private pending:{seq:number;content:string}|null=null;private catalog='';private acknowledged=false;
  private lastSent=0;private retryAt=0;private failures=0;private running:Promise<void>|null=null;private runningEpoch='';private inflight=new Set<Promise<void>>();
  private state='stopped';private diagnostic:string|null=null;private lastAckAt:string|null=null;
  constructor(platform:Pick<PlatformPairing,'credential'>,publication:ExecutionPublication,executor:RemoteExecution,lifecycle:()=>ExecutionCatalog['lifecycle']){this.platform=platform;this.publication=publication;this.executor=executor;this.lifecycle=lifecycle;}
  private exclusive(request:unknown):boolean {
    const op=((request as {call?:{operation?:string}})?.call?.operation)??'';
    return op==='workspace.prepare'||op==='skills.stage'||op==='submit-agent'||op==='artifacts.collect'||op==='artifacts.upload'||op==='artifacts.release'||op==='task.history.release'||op==='task.observation.recheck';
  }
  private identity(credential:NonNullable<ReturnType<PlatformPairing['credential']>>){const {origin,device}=credential;const target={origin,deviceId:device.id,teamId:device.teamId,ownerSubject:device.ownerSubject};return {target,key:JSON.stringify([target,device.generation])};}
  status(){
    const base={scope:'execution_transport',state:this.state,diagnostic:this.diagnostic,lastAckAt:this.lastAckAt,retryAt:this.retryAt?new Date(this.retryAt).toISOString():null,catalogAcknowledged:false,acknowledgedAgents:[] as ExecutionCatalog['agents']};
    if(!this.timer)return {...base,state:'stopped',lastAckAt:null,retryAt:null};
    try{
      const credential=this.platform.credential();if(!credential)return {...base,state:'unpaired',lastAckAt:null,retryAt:null};if(Date.parse(credential.device.expiresAt)<=Date.now())return {...base,state:'authorization_required',diagnostic:'credential_expired',lastAckAt:null};
      const {target,key}=this.identity(credential);if(key!==this.key)return {...base,state:'connecting',lastAckAt:null,retryAt:null};
      const current=parseExecutionCatalog({agents:this.publication.snapshot(target),lifecycle:this.lifecycle(),capabilities:{sessionRecovery:1,toolProfiles:1}});
      // Online transport alone does not prove the current registration/grant revision was published.
      const age=this.lastAckAt?Date.now()-Date.parse(this.lastAckAt):Infinity;
      const catalogAcknowledged=age>=0&&age<=EXECUTION_ACK_FRESH_MS&&this.state==='online'&&this.ws?.readyState===WebSocket.OPEN&&this.acknowledged&&JSON.stringify(current)===this.catalog;
      return {...base,catalogAcknowledged,acknowledgedAgents:catalogAcknowledged?current.agents:[]};
    }
    catch{return {...base,state:'reconnecting',diagnostic:'execution_local_unavailable',lastAckAt:null};}
  }
  start(){if(this.timer)return;this.timer=setInterval(()=>this.tick(),1000);this.timer.unref();this.tick();}
  private disconnect(){const ws=this.ws;this.ws=undefined;this.epoch='';this.acknowledged=false;this.pending=null;ws?.terminate();}
  private send(ws:WebSocket,frame:ExecutionClientFrame){const text=JSON.stringify(frame);if(Buffer.byteLength(text)>EXECUTION_MAX_BYTES)throw Error('execution_output_limit');ws.send(text);}
  private tick(){
    try{
      const credential=this.platform.credential();
      if(!credential||Date.parse(credential.device.expiresAt)<=Date.now()){this.disconnect();this.state=credential?'authorization_required':'unpaired';this.diagnostic=credential?'credential_expired':null;this.lastAckAt=null;this.retryAt=0;return;}
      const {target,key}=this.identity(credential);
      if(key!==this.key){this.disconnect();this.key=key;this.lastAckAt=null;this.failures=0;this.retryAt=0;}
      const catalog=parseExecutionCatalog({agents:this.publication.catalog(target),lifecycle:this.lifecycle(),capabilities:{sessionRecovery:1,toolProfiles:1}});
      if(!catalog.agents.length&&!this.publication.store.hasTasks(target)&&!this.publication.hasWithdrawals(target)){this.disconnect();this.state='disabled';this.diagnostic=null;this.lastAckAt=null;this.retryAt=0;return;}
      if(!this.ws){
        if(Date.now()<this.retryAt)return;
        const url=new URL('/execution-link',credential.origin);url.protocol=url.protocol==='https:'?'wss:':'ws:';
        const ws=new WebSocket(url,EXECUTION_PROTOCOL,{headers:{Authorization:`Bearer ${credential.secret}`},followRedirects:false,handshakeTimeout:8000,maxPayload:EXECUTION_MAX_BYTES,perMessageDeflate:false});
        this.ws=ws;this.seq=0;this.catalog='';this.lastSent=Date.now();this.state='connecting';this.diagnostic=null;this.retryAt=0;
        ws.on('error',()=>{if(this.ws===ws)this.diagnostic??='connection_failed';});
        ws.on('unexpected-response',(_request,response)=>{if(this.ws===ws)this.diagnostic=[401,403].includes(response.statusCode??0)?'authorization_rejected':'connection_failed';response.resume();ws.terminate();});
        ws.on('close',code=>{if(this.ws!==ws)return;this.ws=undefined;this.pending=null;this.epoch='';this.acknowledged=false;this.state=code===4401||this.diagnostic==='authorization_rejected'?'authorization_required':'reconnecting';this.diagnostic=code===4401?'authorization_rejected':this.diagnostic??'connection_lost';this.retryAt=Date.now()+Math.min(30000,1000*2**Math.min(this.failures++,5))+Math.floor(Math.random()*250);});
        ws.on('message',(raw,binary)=>{
          if(this.ws!==ws)return;
          try{
            const current=this.platform.credential();if(!current||this.identity(current).key!==key||Date.parse(current.device.expiresAt)<=Date.now())throw Error();
            if(binary)throw Error();const frame=parseExecutionServerFrame(JSON.parse(raw.toString()));
            if(frame.type==='welcome'){if(this.epoch)throw Error();this.epoch=frame.epoch;this.tick();return;}
            if(frame.epoch!==this.epoch||!this.epoch)throw Error();
            if(frame.type==='ack'){if(!this.pending||frame.seq!==this.pending.seq)throw Error();this.seq=frame.seq;this.catalog=this.pending.content;this.pending=null;this.acknowledged=true;this.state='online';this.lastAckAt=new Date().toISOString();this.diagnostic=null;this.failures=0;this.tick();return;}
            if(!this.acknowledged)throw Error();
            const reply=(frame:ExecutionClientFrame)=>{if(this.ws===ws&&ws.readyState===WebSocket.OPEN)this.send(ws,frame);};
            const isExclusive=this.exclusive(frame.request);
            if(this.running&&(this.runningEpoch!==this.epoch||isExclusive)){reply({type:'reply',epoch:this.epoch,id:frame.id,ok:false,error:'node_busy'});return;}
            const epoch=this.epoch;
            const running=Promise.resolve().then(()=>this.executor.call(target,frame.request)).then(data=>{reply({type:'reply',epoch,id:frame.id,ok:true,data});}).catch(error=>{
              const known=(error instanceof HostControlError||error instanceof ExecutionGrantError)&&/^[a-z_]{1,80}$/.test(error.message);
              try{reply({type:'reply',epoch,id:frame.id,ok:false,error:known?error.message:'node_operation_failed'});}catch{ws.terminate();}
            }).finally(()=>{this.inflight.delete(running);if(this.running===running){this.running=null;this.runningEpoch='';}});
            this.inflight.add(running);
            if(isExclusive){this.running=running;this.runningEpoch=epoch;}
          }catch{this.diagnostic='protocol_rejected';ws.terminate();}
        });return;
      }
      if((!this.epoch||this.pending)&&Date.now()-this.lastSent>20000){this.diagnostic='ack_timeout';this.ws.terminate();return;}
      if(!this.epoch||this.pending||this.ws.readyState!==WebSocket.OPEN)return;
      const content=JSON.stringify(catalog);
      if(content!==this.catalog||Date.now()-this.lastSent>=5000){const seq=this.seq+1;this.pending={seq,content};this.lastSent=Date.now();this.send(this.ws,{type:'catalog',epoch:this.epoch,seq,...catalog});}
    }catch{this.disconnect();this.state='reconnecting';this.diagnostic='execution_local_unavailable';this.retryAt=Date.now()+30000;}
  }
  async close(){clearInterval(this.timer);this.timer=undefined;this.disconnect();await Promise.allSettled([this.running,...this.inflight]);this.state='stopped';this.retryAt=0;}
}
