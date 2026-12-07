import {parseCommandApprovalRequest} from '@agent-console/contracts';
import type {BridgeOptions} from './bridge.ts';

export type ClaudeDevelopmentTool = 'Read'|'Write'|'Edit'|'Bash';
export interface ClaudeToolBinding {
  name: ClaudeDevelopmentTool; input: Readonly<Record<string,unknown>>; fingerprint:string;
  streamSeen:boolean; finished:boolean;
}
/** Strict input projection based on the installed CLI schema; no arbitrary native options. */
export function bindClaudeTool(name:unknown,value:unknown,options:BridgeOptions):ClaudeToolBinding {
  if(!['Read','Write','Edit','Bash'].includes(String(name))||!value||typeof value!=='object'||Array.isArray(value))throw Error('unsupported_tool');
  const input=value as Record<string,unknown>;
  const fields=name==='Bash'?['command','timeout','description','run_in_background','dangerouslyDisableSandbox']:name==='Read'?['file_path','offset','limit','pages']:name==='Write'?['file_path','content']:['file_path','old_string','new_string','replace_all'];
  if(Object.keys(input).some(key=>!fields.includes(key)))throw Error('invalid_tool_input');
  const text=(v:unknown,max:number)=>typeof v==='string'&&v.length<=max&&!v.includes('\0');
  const integer=(v:unknown,min:number,max:number)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max;
  if(name==='Bash'){
    if(Object.hasOwn(input,'description')&&typeof input.description!=='string')throw Error('invalid_tool_input');
    parseCommandApprovalRequest({protocolVersion:1,interactionKind:'command_execution',scope:{...options.scope,interactionId:'validation'},revision:1,expiresAt:new Date(options.now()+options.approvalWaitMs).toISOString(),command:input.command,cwd:options.cwd,reason:input.description??null});
    if(Object.hasOwn(input,'timeout')&&!integer(input.timeout,1,600000)||Object.hasOwn(input,'run_in_background')&&input.run_in_background!==false||Object.hasOwn(input,'dangerouslyDisableSandbox')&&input.dangerouslyDisableSandbox!==false||!options.allowCommand?.(input.command as string,options.cwd))throw Error('command_policy_denied');
  }else{
    if(!text(input.file_path,4096)||!input.file_path||(name==='Read'?!options.allowReadPath?.(input.file_path as string):!options.allowPath(input.file_path as string)))throw Error('file_policy_denied');
    if(name==='Write'&&!text(input.content,262144)||name==='Edit'&&(!text(input.old_string,262144)||!text(input.new_string,262144)||Object.hasOwn(input,'replace_all')&&typeof input.replace_all!=='boolean'))throw Error('invalid_tool_input');
    if(name==='Read'&&(Object.hasOwn(input,'offset')&&!integer(input.offset,1,Number.MAX_SAFE_INTEGER)||Object.hasOwn(input,'limit')&&!integer(input.limit,1,Number.MAX_SAFE_INTEGER)||Object.hasOwn(input,'pages')&&(!text(input.pages,256)||!input.pages)))throw Error('invalid_tool_input');
  }
  const copy=Object.freeze(Object.fromEntries(Object.keys(input).sort().map(key=>[key,input[key]])));
  return {name:name as ClaudeDevelopmentTool,input:copy,fingerprint:JSON.stringify(copy),streamSeen:false,finished:false};
}
/** Only the scalar text is retained, never local raw-output paths or arbitrary result metadata. */
export function claudeToolOutput(content:unknown):{output:string;outputTruncated:boolean} {
  let output='',length=0;
  const add=(text:string)=>{length+=text.length;output+=text.slice(0,Math.max(0,16384-output.length));};
  if(typeof content==='string')add(content);
  else if(Array.isArray(content))for(const block of content)if(block&&typeof block==='object'&&block.type==='text'&&typeof block.text==='string')add(block.text);
  return {output,outputTruncated:length>16384};
}
export function foregroundBashResult(value:unknown):boolean {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const result=value as Record<string,unknown>;
  return typeof result.stdout==='string'&&typeof result.stderr==='string'&&result.interrupted===false&&
    result.backgroundTaskId===undefined&&result.backgroundedByUser!==true&&result.timedOutAfterMs===undefined&&result.dangerouslyDisableSandbox!==true;
}
