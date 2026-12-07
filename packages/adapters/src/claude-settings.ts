import {isAbsolute,join,resolve} from 'node:path';
import {readdirSync,realpathSync} from 'node:fs';
import {workspaceProtectedDirectories} from '@agent-console/contracts';

/** Compile the native root deny without mounting over usr-merge symlink aliases. */
export function claudeReadDenyPaths(platform=process.platform,entries=()=>readdirSync('/'),canonical=(path:string)=>realpathSync(path)):string[] {
  if(platform!=='linux')return ['/'];
  try {
    const paths=[...new Set(entries().filter(name=>!['proc','dev','sys'].includes(name)).map(name=>{
      if(!name||name==='.'||name==='..'||name.includes('/')||/[\x00-\x1f\x7f]/.test(name))throw Error();
      const path=canonical('/'+name);if(!isAbsolute(path)||path==='/'||resolve(path)!==path)throw Error();return path;
    }))].sort();
    if(!paths.length)throw Error();
    return paths.filter(path=>!paths.some(parent=>parent!==path&&path.startsWith(parent+'/')));
  }catch{throw Error('claude_settings_root_boundary_unavailable');}
}

export function claudeDevelopmentSettings(cwd:string,runtimeReadPaths:readonly string[]=[],scratchDirectory?:string) {
  if(!isAbsolute(cwd)||runtimeReadPaths.length>32||runtimeReadPaths.some(path=>!isAbsolute(path))||scratchDirectory!==undefined&&!isAbsolute(scratchDirectory))throw Error('invalid_claude_settings_paths');
  const root=resolve(cwd),scratch=scratchDirectory===undefined?[]:[resolve(scratchDirectory)],reads=[...new Set([root,...runtimeReadPaths.map(path=>resolve(path)),...scratch])].sort();
  return {disableAllHooks:true,permissions:{ask:['Read','Write','Edit','Bash'],allow:[],additionalDirectories:[],blockReadsOutsideWorkingDirectories:true},
    sandbox:{enabled:true,failIfUnavailable:true,allowUnsandboxedCommands:false,autoAllowBashIfSandboxed:false,excludedCommands:[],enableWeakerNestedSandbox:false,enableWeakerNetworkIsolation:false,
      filesystem:{disabled:false,allowWrite:scratch,denyWrite:workspaceProtectedDirectories.map(name=>join(root,name)),denyRead:claudeReadDenyPaths(),allowRead:reads},
      network:{allowedDomains:[],deniedDomains:['*'],allowUnixSockets:[],allowAllUnixSockets:false,allowLocalBinding:false}}};
}
type Settings=ReturnType<typeof claudeDevelopmentSettings>;
const object=(value:unknown):Record<string,any>|null=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:null;
const strings=(value:unknown):value is string[]=>Array.isArray(value)&&value.every(item=>typeof item==='string');
const same=(actual:unknown,expected:readonly string[])=>strings(actual)&&actual.length===expected.length&&new Set(actual).size===expected.length&&expected.every(item=>actual.includes(item));
const includes=(actual:unknown,expected:readonly string[])=>strings(actual)&&expected.every(item=>actual.includes(item));
/** Only finite check names leave this function. Effective settings can contain credentials. */
export function inspectClaudeDevelopmentSettings(response:unknown,expected:Settings) {
  const data=object(response),effective=object(data?.effective),sandbox=object(effective?.sandbox),permissions=object(effective?.permissions);
  const filesystem=object(sandbox?.filesystem),network=object(sandbox?.network);
  const checks={
    response:!!effective&&(data?.errors===undefined||Array.isArray(data.errors)&&data.errors.length===0),
    sandbox:sandbox?.enabled===true&&sandbox.failIfUnavailable===true&&sandbox.allowUnsandboxedCommands===false&&sandbox.autoAllowBashIfSandboxed===false&&same(sandbox.excludedCommands,[])&&sandbox.enableWeakerNestedSandbox===false&&sandbox.enableWeakerNetworkIsolation===false,
    filesystem:filesystem?.disabled===false&&same(filesystem.allowWrite,expected.sandbox.filesystem.allowWrite)&&includes(filesystem.denyWrite,expected.sandbox.filesystem.denyWrite)&&includes(filesystem.denyRead,expected.sandbox.filesystem.denyRead)&&same(filesystem.allowRead,expected.sandbox.filesystem.allowRead),
    network:!!network&&same(network.allowedDomains,[])&&includes(network.deniedDomains,['*'])&&same(network.allowUnixSockets,[])&&network.allowAllUnixSockets===false&&network.allowLocalBinding===false&&network.httpProxyPort===undefined&&network.socksProxyPort===undefined,
    permissions:!!permissions&&includes(permissions.ask,expected.permissions.ask)&&same(permissions.allow,[])&&same(permissions.additionalDirectories,[])&&permissions.blockReadsOutsideWorkingDirectories===true,
    hooks:effective?.disableAllHooks===true,
  };
  return {passed:Object.values(checks).every(Boolean),checks};
}

export interface ClaudeSettingsTransport {send(message:unknown):void;messages:AsyncIterable<unknown>}
/** No user or shell frames: this exchange cannot initiate a model turn or a command. */
export async function readClaudeDevelopmentSettings(transport:ClaudeSettingsTransport,expected:Settings,timeoutMs:number,requiredMcp?:string) {
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>30000)throw Error('invalid_settings_timeout');
  let timer:ReturnType<typeof setTimeout>|undefined;
  const exchange=async()=>{
    let phase:'initialize'|'settings'|'mcp'='initialize',sequence=0,id='fleet-settings-initialize';
    let inspection:ReturnType<typeof inspectClaudeDevelopmentSettings>|undefined;
    const send=(subtype:string)=>transport.send({type:'control_request',request_id:id,request:{subtype}});
    send('initialize');
    const iterator=transport.messages[Symbol.asyncIterator]();
    while(true){
      const item=await iterator.next();if(item.done)break;
      const message=object(item.value);
      if(message?.type!=='control_response')throw Error('claude_settings_unexpected_message');
      const response=object(message.response);
      if(response?.request_id!==id)throw Error('claude_settings_response_mismatch');
      if(response.subtype!=='success')throw Error('claude_settings_request_failed');
      if(phase==='initialize'){phase='settings';id='fleet-settings-read';send('get_settings');continue;}
      if(phase==='settings'){
        inspection=inspectClaudeDevelopmentSettings(response.response,expected);
        if(!inspection.passed||!requiredMcp)return inspection;
        phase='mcp';
      }else{
        const servers=object(response.response)?.mcpServers;
        if(!Array.isArray(servers)||servers.length!==1||servers[0]?.name!==requiredMcp)throw Error('claude_settings_permission_channel_unavailable');
        if(servers[0].status==='connected')return {...inspection!,checks:{...inspection!.checks,permissionChannel:true}};
        if(servers[0].status!=='pending')throw Error('claude_settings_permission_channel_unavailable');
        await new Promise(resolve=>setTimeout(resolve,200));
      }
      id='fleet-settings-mcp-'+(++sequence);send('mcp_status');
    }
    throw Error('claude_settings_response_missing');
  };
  try{return await Promise.race([exchange(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('claude_settings_timeout')),timeoutMs);})]);}
  finally{clearTimeout(timer);}
}
