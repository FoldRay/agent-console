import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { createConnection } from 'node:net';
import WebSocket from 'ws';
import type { ObservedSession } from '@agent-console/contracts';
import { directoryIdentity, withinObservationRoot, checkObservationRoots, observationTitle } from './observation-scope.ts';
import type { ObservationRoot } from './observation-scope.ts';

export interface CodexObservationEndpoint { path: string; directory: string; identity: string }
const MAX_THREADS=1000, MAX_FRAME=1024*1024, MAX_TOTAL=8*MAX_FRAME;
const idValid=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
/** Local opt-in only. Never discovers, creates or starts a native server. */
export function pinCodexObservationEndpoint(path:string):CodexObservationEndpoint {
  if(process.platform==='win32')throw Error('observation_endpoint_unsupported');
  if(!isAbsolute(path)||/[\x00-\x1f\x7f]/.test(path)||path.length>4096)throw Error('observation_endpoint_invalid');
  const directory=dirname(path);
  const endpoint={path,directory,identity:directoryIdentity(directory)};
  checkCodexObservationEndpoint(endpoint);return endpoint;
}
export function checkCodexObservationEndpoint(endpoint:CodexObservationEndpoint):void {
  if(process.platform==='win32')throw Error('observation_endpoint_unsupported');
  if(realpathSync(endpoint.directory)!==endpoint.directory||dirname(endpoint.path)!==endpoint.directory||directoryIdentity(endpoint.directory)!==endpoint.identity)throw Error('observation_endpoint_changed');
  const socket=lstatSync(endpoint.path);
  if(!socket.isSocket()||socket.uid!==process.getuid?.())throw Error('observation_endpoint_invalid');
}

export function parseCodexObservation(rows:unknown[],roots:readonly ObservationRoot[],includeTitles:boolean):ObservedSession[]{
  checkObservationRoots(roots);if(rows.length>MAX_THREADS)throw Error('observation_output_limit');
  const ordered=[...roots].sort((a,b)=>b.directory.length-a.directory.length||a.workspaceId.localeCompare(b.workspaceId));
  const ids=new Set<string>(),sessions:ObservedSession[]=[];
  for(const row of rows){
    if(!record(row)||!idValid(row.id)||typeof row.cwd!=='string'||!isAbsolute(row.cwd)||row.cwd.includes('\0')||!record(row.status))throw Error('observation_schema_unsupported');
    if(ids.has(row.id))throw Error('observation_duplicate_session');ids.add(row.id);
    // The Codex TUI starts a separate thread solely to generate a chat title.
    // It reports the same client source and idle state as an interactive chat.
    if(row.threadSource==='thread_title')continue;
    let cwd:string;try{cwd=realpathSync(row.cwd);}catch{continue;}
    const root=ordered.find(r=>withinObservationRoot(r.directory,cwd));if(!root)continue;
    if(!Number.isSafeInteger(row.createdAt)||Number(row.createdAt)<0||Number(row.createdAt)>8640000000000)throw Error('observation_schema_unsupported');
    let state:ObservedSession['state']='unknown',processState:ObservedSession['processState']=null;
    const flags=row.status.activeFlags;
    if(row.status.type==='idle'){state='idle';processState='idle';}
    else if(row.status.type==='systemError')state='failed';
    else if(row.status.type==='active'&&Array.isArray(flags)&&flags.every(f=>f==='waitingOnApproval'||f==='waitingOnUserInput')){
      state=flags.includes('waitingOnApproval')?'awaiting_approval':flags.includes('waitingOnUserInput')?'waiting_user':'running';processState=state==='running'?'busy':'waiting';
    }
    // An unloaded/unknown runtime status never proves a successful turn or termination.
    let kind:ObservedSession['kind'];
    if(row.source==='cli'||row.source==='vscode')kind='interactive';
    else if(row.source==='exec'||row.source==='appServer'||record(row.source)&&'subAgent' in row.source)kind='background';
    else throw Error('observation_schema_unsupported');
    sessions.push({sourceSessionId:`${kind}:${row.id}`,nativeSessionId:row.id,workspaceId:root.workspaceId,name:includeTitles?observationTitle(row.name)||'Codex 会话':'Codex 会话',kind,state,processState,turnState:null,startedAt:new Date(Number(row.createdAt)*1000).toISOString(),lastActivityAt:null});
  }
  checkObservationRoots(roots);return sessions.sort((a,b)=>a.sourceSessionId.localeCompare(b.sourceSessionId));
}

/** Fixed read-only RPC sequence over an explicitly authorized local Unix socket. */
export async function readCodexObservation(endpoint:CodexObservationEndpoint,signal:AbortSignal):Promise<unknown[]> {
  checkCodexObservationEndpoint(endpoint);signal.throwIfAborted();
  // A fixed HTTP URL only supplies the WebSocket handshake. All bytes travel through
  // createConnection(path); no TCP/DNS, redirects, Origin or compression negotiation.
  const ws=new WebSocket('ws://localhost/',{createConnection:()=>createConnection(endpoint.path),perMessageDeflate:false,followRedirects:false,maxPayload:MAX_FRAME,handshakeTimeout:10000});
  let bytes=0,seq=0,failure:Error|undefined;
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>();
  let openResolve:()=>void,openReject:(error:Error)=>void;
  const opened=new Promise<void>((resolve,reject)=>{openResolve=resolve;openReject=reject;});
  function fail(code:string){if(failure)return;failure=Error(code);openReject(failure);for(const p of pending.values())p.reject(failure);pending.clear();ws.terminate();}
  const timer=setTimeout(()=>fail('observation_timeout'),10000),abort=()=>fail('observation_cancelled');
  signal.addEventListener('abort',abort,{once:true});
  ws.on('open',()=>openResolve());ws.on('error',error=>fail((error as NodeJS.ErrnoException).code==='WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'?'observation_output_limit':'observation_source_unavailable'));ws.on('close',()=>fail('observation_source_unavailable'));
  ws.on('message',(data,binary)=>{
    bytes+=Array.isArray(data)?data.reduce((n,b)=>n+b.length,0):data.byteLength;if(binary||bytes>MAX_TOTAL){fail('observation_output_limit');return;}
    let message:unknown;try{message=JSON.parse(data.toString());}catch{fail('observation_schema_unsupported');return;}
    if(!record(message)){fail('observation_schema_unsupported');return;}
    if('method'in message){if('id'in message)fail('observation_unexpected_request');return;}
    if(typeof message.id!=='number'||!pending.has(message.id)){fail('observation_schema_unsupported');return;}
    const p=pending.get(message.id)!;pending.delete(message.id);
    if('error'in message)p.reject(Error('observation_source_unavailable'));else if(!record(message.result))p.reject(Error('observation_schema_unsupported'));else p.resolve(message.result);
  });
  async function rpc(method:string,params:unknown):Promise<Record<string,unknown>>{
    if(failure)throw failure;const id=++seq;
    return new Promise((resolve,reject)=>{pending.set(id,{resolve:r=>resolve(r as Record<string,unknown>),reject});ws.send(JSON.stringify({id,method,params}),error=>{if(error)fail('observation_source_unavailable');});});
  }
  try{
    if(signal.aborted)abort();await opened;
    await rpc('initialize',{clientInfo:{name:'agent_fleet_readonly_observer',version:'1'}});ws.send(JSON.stringify({method:'initialized',params:{}}));
    const ids=new Set<string>(),cursors=new Set<string>();let cursor:string|null=null;
    do{
      const list=await rpc('thread/loaded/list',{limit:100,...(cursor?{cursor}:{})});
      if(!Array.isArray(list.data)||!list.data.every(idValid)||list.nextCursor!==null&&list.nextCursor!==undefined&&typeof list.nextCursor!=='string')throw Error('observation_schema_unsupported');
      for(const id of list.data){if(ids.has(id))throw Error('observation_duplicate_session');ids.add(id);if(ids.size>MAX_THREADS)throw Error('observation_output_limit');}
      cursor=typeof list.nextCursor==='string'?list.nextCursor:null;
      if(cursor!==null){if(!cursor||cursors.has(cursor)||cursors.size>=MAX_THREADS)throw Error('observation_schema_unsupported');cursors.add(cursor);}
    }while(cursor!==null);
    const rows:unknown[]=[];
    for(const id of ids){const read=await rpc('thread/read',{threadId:id,includeTurns:false});if(!record(read.thread)||read.thread.id!==id)throw Error('observation_schema_unsupported');rows.push(read.thread);}
    checkCodexObservationEndpoint(endpoint);return rows;
  }finally{clearTimeout(timer);signal.removeEventListener('abort',abort);ws.terminate();}
}
