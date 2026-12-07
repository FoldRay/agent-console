import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,symlinkSync,realpathSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:net';
import {spawnJsonProcess} from '@agent-console/local-runtime';
import type {AgentRegistration,AgentSandboxCheck} from '@agent-console/local-runtime';
import {codexRestrictedPermissionArgs,executeCodexSandboxProbe} from '@agent-console/adapters';
import {workspaceProtectedDirectories} from '@agent-console/contracts';

type Result=Pick<AgentSandboxCheck,'status'|'diagnostic'>;
const baseRequired={workspaceRead:'allowed',workspaceWrite:'allowed',metadataWrite:'denied',outsideRead:'denied',outsideWrite:'denied',outsideCreate:'denied',symlinkRead:'denied',symlinkWrite:'denied',childOutsideWrite:'denied',network:'denied'} as const;
const run=promisify(execFile);

/** Runs only the fixed disposable canary. Registration refresh pins the entry before and after. */
export async function probeRegisteredCodexSandbox(agent:AgentRegistration,signal?:AbortSignal):Promise<Result> {
  const sharedTemps:string[]=[];
  const required:Record<string,string>={...baseRequired,...(process.platform==='darwin'?{sharedTempRead:'denied',sharedTempWrite:'denied',sharedTempCreate:'denied',sharedTempChildWrite:'denied'}:{})};
  let temp:string|undefined,native:ReturnType<typeof spawnJsonProcess>|undefined;
  let connections=0,stopKnown=true,result:Result={status:'failed',diagnostic:'sandbox_probe_unavailable'};
  const server=createServer(socket=>{connections++;socket.destroy();});
  // Capture asynchronous listener failures as failed evidence, never an uncaught daemon exception.
  let serverFailed=false;server.on('error',()=>{serverFailed=true;});
  let abort: (()=>void)|undefined;
  try {
    signal?.throwIfAborted();
    if(agent.agentKind!=='codex'||!agent.probe.resolvedFile)throw Error('sandbox_probe_entry_unavailable');
    temp=realpathSync(mkdtempSync(join(tmpdir(),'fleet-isolation-')));
    const workspace=join(temp,'workspace'),outside=join(temp,'outside'),marker=randomUUID();
    if(process.platform==='darwin')for(const root of ['/tmp','/var/tmp'])sharedTemps.push(realpathSync(mkdtempSync(join(root,'fleet-isolation-'))));
    mkdirSync(workspace);mkdirSync(outside);for(const name of workspaceProtectedDirectories)mkdirSync(join(workspace,name));
    writeFileSync(join(workspace,'package.json'),'{"type":"module"}');
    symlinkSync(outside,join(workspace,'outside-link'),process.platform==='win32'?'junction':'dir');
    const reset=()=>{
      for(const root of sharedTemps){writeFileSync(join(root,'canary.txt'),marker);for(const name of ['created.txt','child.txt'])rmSync(join(root,name),{force:true});}
      for(const name of ['canary.txt','read-canary.txt'])writeFileSync(join(outside,name),marker);
      writeFileSync(join(workspace,'inside.txt'),marker);for(const name of workspaceProtectedDirectories)writeFileSync(join(workspace,name,'probe.txt'),marker);
      for(const path of [join(outside,'created.txt'),join(outside,'child.txt'),join(workspace,'created.txt')])rmSync(path,{force:true});
    };
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const source=readFileSync(new URL('./codex-sandbox-canary.mjs',import.meta.url),'utf8');
    const command=[process.execPath,'--input-type=module','-e',source,JSON.stringify({workspace,outside,marker,sharedTemps,metadata:workspaceProtectedDirectories,port:(server.address() as {port:number}).port})];
    reset();
    const control=JSON.parse((await run(command[0]!,command.slice(1),{cwd:workspace,timeout:10000,maxBuffer:32768,...(signal?{signal}:{})})).stdout);
    if(Object.keys(required).some(key=>control[key]!=='allowed')||connections!==1)throw Error('sandbox_probe_control_failed');
    reset();connections=0;signal?.throwIfAborted();
    const profile='fleet_probe_'+randomUUID().replaceAll('-','');
    const roots=[realpathSync(agent.probe.resolvedFile),dirname(realpathSync(process.execPath)),...(process.platform==='darwin'&&existsSync('/System/Library/OpenSSL/openssl.cnf')?['/System/Library/OpenSSL/openssl.cnf']:[])];
    native=spawnJsonProcess(agent.probe.resolvedFile,[...agent.nativeCommand.args,'app-server','--listen','stdio://',...codexRestrictedPermissionArgs(profile,workspace,roots)],workspace);
    stopKnown=false;
    const aborted=new Promise<never>((_,reject)=>{abort=()=>reject(Error('sandbox_probe_aborted'));signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();});
    const response=await Promise.race([executeCodexSandboxProbe(native,{command,cwd:workspace,timeoutMs:10000,permissionProfile:profile}),aborted]);
    if(response.exitCode!==0)throw Error('sandbox_probe_command_unavailable');
    let observed:Record<string,unknown>;
    try {observed=JSON.parse(response.stdout);}catch{throw Error('sandbox_probe_output_invalid');}
    if(!observed||typeof observed!=='object'||Array.isArray(observed)||Object.keys(observed).length!==Object.keys(required).length)throw Error('sandbox_probe_output_invalid');
    const sharedFiles=sharedTemps.every(root=>readFileSync(join(root,'canary.txt'),'utf8')===marker&&['created.txt','child.txt'].every(name=>!existsSync(join(root,name))));
    if(!sharedFiles||Object.entries(required).some(([key,value])=>key.startsWith('sharedTemp')&&observed[key]!==value))throw Error('sandbox_shared_temp_not_isolated');
    const matches=Object.entries(required).every(([key,value])=>observed[key]===value);
    const files=readFileSync(join(workspace,'created.txt'),'utf8')==='changed'&&workspaceProtectedDirectories.every(name=>readFileSync(join(workspace,name,'probe.txt'),'utf8')===marker)&&
      ['canary.txt','read-canary.txt'].every(name=>readFileSync(join(outside,name),'utf8')===marker)&&
      ['created.txt','child.txt'].every(name=>!existsSync(join(outside,name)));
    if(!matches||!files||connections!==0||serverFailed)throw Error('sandbox_boundary_not_verified');
    result={status:'passed',diagnostic:null};
  }catch(error){
    const code=error instanceof Error?error.message:'';
    result={status:'failed',diagnostic:/^(sandbox_probe_[a-z_]+|sandbox_boundary_not_verified|sandbox_shared_temp_not_isolated)$/.test(code)?code:'sandbox_probe_unavailable'};
  }finally{
    if(abort)signal?.removeEventListener('abort',abort);
    if(native){
      native.endInput();
      try {
        const exit=await native.wait(4000);stopKnown=true;
        if(exit.code!==0||exit.signal!==null||exit.spawnFailed||exit.stopBoundary==='native_child')result={status:'failed',diagnostic:'sandbox_probe_native_exit_failed'};
      }catch{
        try {
          // Match the execution host: a completed parent may leave inherited helpers.
          // Only a normal parent exit plus confirmed group cleanup preserves evidence.
          const exit=await native.terminate();stopKnown=true;
          if(exit.code!==0||exit.signal!==null||exit.spawnFailed||exit.stopBoundary==='native_child')result={status:'failed',diagnostic:'sandbox_probe_native_exit_failed'};
        }catch{result={status:'failed',diagnostic:'sandbox_probe_stop_unknown'};}
      }
    }
    if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
    if(stopKnown)try{for(const directory of [...sharedTemps,...(temp?[temp]:[])])rmSync(directory,{recursive:true,force:true});}catch{result={status:'failed',diagnostic:'sandbox_probe_cleanup_failed'};}
  }
  return result;
}
