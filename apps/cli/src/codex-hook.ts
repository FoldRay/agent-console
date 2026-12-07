import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {codexObservationHookEvents,sanitizeCodexObservationHook} from '@agent-console/contracts';
import {connectDaemonControl,readDaemonDescriptor} from '@agent-console/local-runtime/daemon-channel';
/** Generates reviewable config, never edits or trusts native hook configuration. */
export function codexHookConfig(directory:string,id:string,revision:number,platform=process.platform) {
  const quote=(v:string)=>{
    if(/[\x00-\x1f\x7f]/.test(v))throw Error('invalid_hook_command_path');
    if(platform==='win32') {if(/["%!]/.test(v))throw Error('unsupported_hook_command_path');return '"'+v+'"';}
    return "'"+v.replaceAll("'","'\\''")+"'";
  };
  const command=[process.execPath,fileURLToPath(new URL('./codex-hook-entry.mjs',import.meta.url)),resolve(directory),id,String(revision)].map(quote).join(' ');
  return {hooks:Object.fromEntries(codexObservationHookEvents.map(event=>[event,[{hooks:[{type:'command',command,timeout:3}]}]]))};
}
/** Silence and success are deliberate: observation must never decide approval or inject context. */
export async function forwardCodexHook(argv:string[],input:NodeJS.ReadableStream=process.stdin) {
  let client:Awaited<ReturnType<typeof connectDaemonControl>>|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let finished=false;
  try {
    await Promise.race([(async()=>{
      if(argv.length!==3||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(argv[1]!)||!/^\d+$/.test(argv[2]!))return;
      const revision=Number(argv[2]);if(!Number.isSafeInteger(revision)||revision<1)return;
      const chunks:Buffer[]=[];let bytes=0;for await(const chunk of input){if(finished)return;const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);bytes+=b.length;if(bytes>1024*1024)return;chunks.push(b);}
      if(finished)return;
      const event=sanitizeCodexObservationHook(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const connected=await connectDaemonControl(readDaemonDescriptor(resolve(argv[0]!)),700);
      if(finished){connected.close();return;}
      client=connected;
      await client.request({operation:'observation.hook',payload:{registrationId:argv[1]!,expectedRevision:revision,event}});
    })(),new Promise<void>(r=>{timer=setTimeout(r,1500);})]);
  }catch{/* No native content in logs, output or diagnostic messages. */}
  finally{finished=true;clearTimeout(timer);client?.close();}
}
