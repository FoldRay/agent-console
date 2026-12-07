import {fork} from 'node:child_process';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createWindowsJob} from './windows-job.ts';
import type {WindowsJob} from './windows-job.ts';
import type {NativeExit} from './json-process.ts';
/** The injected Job implementation is for deterministic protocol tests, never platform configuration. */
export function spawnWindowsJobProcess(file:string,args:readonly string[],cwd:string,environment?:Readonly<Record<string,string>>,createJob:()=>WindowsJob=createWindowsJob){
  const job=createJob();
  const helperEnv={...process.env};
  for(const key of Object.keys(helperEnv))if(['NODE_OPTIONS','NODE_PATH','NODE_CHANNEL_FD','NODE_CHANNEL_SERIALIZATION_MODE'].includes(key.toUpperCase()))delete helperEnv[key];
  let child:ChildProcessWithoutNullStreams;
  try{child=fork(fileURLToPath(new URL('./windows-job-helper.mjs',import.meta.url)),[],{cwd,env:helperEnv,execArgv:[],stdio:['pipe','pipe','pipe','ipc'],windowsHide:true}) as ChildProcessWithoutNullStreams;}
  catch(error){job.close();throw error;}
  let result:NativeExit|undefined,failed=false,confirmed=false;
  child.on('error',()=>{failed=true;});
  child.on('message',value=>{
    const m=value as Record<string,unknown>;
    if(result||!m||m.type!=='native.exit'||Object.keys(m).length!==4||!(m.code===null||Number.isSafeInteger(m.code))||!(m.signal===null||typeof m.signal==='string')||typeof m.spawnFailed!=='boolean'){failed=true;return;}
    result={code:m.code as number|null,signal:m.signal as string|null,spawnFailed:m.spawnFailed};
  });
  const exit=new Promise<NativeExit>(resolve=>child.once('close',()=>{
    if(!result)failed=true;
    resolve(!failed&&result?result:{code:null,signal:null,spawnFailed:false});
  }));
  try{
    if(child.pid===undefined)throw new Error('windows_job_assign_failed');
    job.attach(child.pid);
    child.send({type:'start',file,args,cwd,env:{...process.env,...environment}},error=>{if(error)failed=true;});
  }catch(error){child.kill();job.close();throw error;}
  return {
    child,exit,
    status():'gone'|'alive'|'unknown'{if(confirmed)return 'gone';try{return job.active()===0?'gone':'alive';}catch{return 'unknown';}},
    terminate(){if(!confirmed)job.terminate();},
    confirm(){if(!confirmed){if(job.active()!==0)throw new Error('native_stop_unconfirmed');job.close();confirmed=true;}},
    failureReason:()=>failed?'native_supervisor_failed':result?.spawnFailed?'native_spawn_failed':null,
  };
}
