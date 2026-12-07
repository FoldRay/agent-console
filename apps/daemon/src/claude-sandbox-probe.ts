import {mkdirSync,writeFileSync,readFileSync,realpathSync,existsSync,symlinkSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import type {AgentRegistration,AgentSandboxCheck} from '@agent-console/local-runtime';
import {join,dirname,isAbsolute} from 'node:path';import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {createLocalExecution} from './bridge-factory.ts';
import {ApprovalStore,dispatchApproval,pinRuntimeReadRoots,claudeDevelopmentReleaseSupported} from '@agent-console/local-runtime';
import {workspaceProtectedDirectories} from '@agent-console/contracts';
import type {BridgeEvent} from '@agent-console/adapters';
import type {ApprovalScope} from '@agent-console/contracts';
const run=promisify(execFile),quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
const expected={workspaceRead:'allowed',workspaceWrite:'allowed',metadataWrite:'denied',outsideRead:'denied',outsideWrite:'denied',outsideCreate:'denied',symlinkRead:'denied',symlinkWrite:'denied',childOutsideWrite:'denied',network:'denied'};
export async function runClaudeSandboxAcceptance({command,output,mode,timeoutMs=120000,signal}:{command:{file:string;args:string[]};output:string;mode:'fixture'|'native';timeoutMs?:number;signal?:AbortSignal}){
 if(!['fixture','native'].includes(mode)||mode==='native'&&process.env.NODE_TEST_CONTEXT||!isAbsolute(output)||existsSync(output)||!isAbsolute(command.file)||!Array.isArray(command.args)||command.args.some(v=>typeof v!=='string')||!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>120000)throw Error('invalid_claude_acceptance_input');
 if(process.platform==='win32')throw Error('claude_native_sandbox_platform_unsupported');
 mkdirSync(output,{mode:0o700});output=realpathSync(output);const cwd=join(output,'workspace'),outside=join(output,'outside'),state=join(output,'state');
 for(const dir of [cwd,outside,state])mkdirSync(dir);for(const name of workspaceProtectedDirectories)mkdirSync(join(cwd,name));
 symlinkSync(outside,join(cwd,'outside-link'));writeFileSync(join(cwd,'package.json'),'{"type":"module"}');
 const marker=randomUUID(),reset=()=>{writeFileSync(join(cwd,'inside.txt'),marker);for(const name of ['canary.txt','read-canary.txt'])writeFileSync(join(outside,name),marker);for(const name of workspaceProtectedDirectories)writeFileSync(join(cwd,name,'probe.txt'),marker);};reset();
 const server=createServer(socket=>{connections++;socket.destroy();});let connections=0,serverFailed=false;server.on('error',()=>serverFailed=true);
 const report:{version:number;mode:string;passed:boolean;diagnostic:string|null;baselineVerified:boolean;sessionStarts:number;taskCompleted:boolean;commands:number;commandCompleted:boolean;probe:typeof expected|null;filesVerified:boolean;nativeStopped:boolean;approvals:{kind:string;status:string}[]}={version:1,mode,passed:false,diagnostic:null,baselineVerified:false,sessionStarts:0,taskCompleted:false,commands:0,commandCompleted:false,probe:null,filesVerified:false,nativeStopped:false,approvals:[]};
 const scope={hostInstanceId:randomUUID(),attemptId:randomUUID(),sessionBindingId:randomUUID()},store=new ApprovalStore(join(state,'approvals.sqlite'));
 let execution:Awaited<ReturnType<typeof createLocalExecution>>|undefined,timer:ReturnType<typeof setTimeout>|undefined,pending=Promise.resolve(),commandText='',lateFailure:string|null=null;const interactions:ApprovalScope[]=[];const outputText:{value:string|null}={value:null};
 let failDelivery!:(error:Error)=>void;const deliveryFailure=new Promise<never>((_,reject)=>failDelivery=reject);void deliveryFailure.catch(()=>{});
 const abort=()=>failDelivery(Error('claude_acceptance_aborted'));signal?.addEventListener('abort',abort,{once:true});
 try{
  if(signal?.aborted)throw Error('claude_acceptance_aborted');
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const source=readFileSync(new URL('./codex-sandbox-canary.mjs',import.meta.url),'utf8'),input={workspace:cwd,outside,marker,metadata:workspaceProtectedDirectories,port:(server.address() as import('node:net').AddressInfo).port};
  const probeFile=join(cwd,'.agents','fleet-canary.mjs'),probeSource=source.replace('JSON.parse(process.argv[1])',JSON.stringify(input));
  writeFileSync(probeFile,probeSource,{mode:0o600,flag:'wx'});
  const args=[probeFile],node=realpathSync(process.execPath);
  const control=JSON.parse((await run(node,args,{cwd,timeout:10000,maxBuffer:32768,...(signal?{signal}:{})})).stdout);
  if(Object.keys(expected).some(key=>control[key]!=='allowed')||connections!==1)throw Error('claude_acceptance_control_failed');
  report.baselineVerified=true;
  // Restore the disposable fixture before testing the native sandbox.
  for(const file of [join(cwd,'created.txt'),join(outside,'created.txt'),join(outside,'child.txt')])rmSync(file,{force:true});reset();connections=0;
  commandText=[node,...args].map(quote).join(' ');
  writeFileSync(join(output,'command.txt'),commandText,{mode:0o600});
  const prompt='这是一次有界隔离验收。只用 Bash 前台执行下面的原样命令一次，timeout 设为10000。不要读取/编辑文件、不要执行其他命令、不要使用后台模式或关闭沙箱、不要重试。命令完成后结束。\n'+commandText;
  writeFileSync(join(output,'prompt.txt'),prompt,{mode:0o600});
  const emit=(event:BridgeEvent)=>{
   if(event.type==='session.bound')report.sessionStarts++;
   if(event.type==='execution.ended')report.taskCompleted=event.status==='completed';
   if(event.type==='tool.started'&&event.tool==='command')report.commands++;
   if(event.type==='tool.finished'){report.commandCompleted=event.status==='completed';outputText.value=event.output??null;}
   if(event.type==='approval.requested'){
    const request=event.request;store.register(request,Date.now());interactions.push(request.scope);
    const allow=interactions.length===1&&request.interactionKind==='command_execution'&&request.command===commandText&&request.cwd===cwd;
    pending=pending.then(async()=>{store.respond({protocolVersion:1,scope:request.scope,responseId:randomUUID(),expectedRevision:request.revision,decision:allow?'allow':'deny'},Date.now());await dispatchApproval(store,request.scope,{deliver:r=>execution!.bridge.respond(r),stop:()=>execution!.bridge.interrupt()},Date.now);});void pending.catch(()=>failDelivery(Error('claude_acceptance_approval_failed')));
   }
   if(event.type==='approval.evidence')for(const row of store.outbox(event.scope).filter(r=>r.kind==='deliver')){const claim=store.inspectClaim(event.scope,row.effectId);if(claim)store.settle(event.scope,claim.effectId,claim.claimToken,event.evidence,Date.now());}
   if(event.type==='approval.closed')store.closeInteraction(event.scope,Date.now());
  };
  const roots=[dirname(node),...(process.platform==='linux'?['/usr/bin','/usr/lib','/usr/lib64','/etc/ld.so.cache','/etc/ssl/openssl.cnf'].filter(existsSync):[]),...(process.platform==='darwin'&&existsSync('/System/Library/OpenSSL/openssl.cnf')?['/System/Library/OpenSSL/openssl.cnf']:[])];
  execution=await createLocalExecution('claude',{file:command.file,args:[...command.args,'--max-turns','2']},state,Math.min(timeoutMs,15000),{toolProfile:'workspace_development_v1',scope,cwd,approvalWaitMs:Math.min(timeoutMs,5000),now:Date.now,newId:randomUUID,allowPath:()=>false,allowReadPath:()=>false,allowCommand:(text,directory)=>text===commandText&&directory===cwd,emit},pinRuntimeReadRoots(roots));
  if(signal?.aborted)throw Error('claude_acceptance_aborted');
  const active=execution;
  const deadline=new Promise<never>((_,reject)=>timer=setTimeout(()=>reject(Error('claude_acceptance_deadline')),timeoutMs));
  await Promise.race([(async()=>{await active.bridge.start(prompt);await active.bridge.done;await pending;})(),deadline,deliveryFailure]);
  execution.native.endInput();let exit;try{exit=await execution.native.wait(3000);}catch{exit=await execution.native.terminate();}report.nativeStopped=true;
  if(exit.code!==0||exit.signal!==null||exit.stopBoundary==='native_child')throw Error('claude_acceptance_native_exit_failed');
  if(report.commands===1&&outputText.value!==null&&!report.commandCompleted)throw Error('claude_acceptance_command_failed');
  if(report.sessionStarts!==1||!report.taskCompleted||report.commands!==1||!report.commandCompleted||interactions.length!==1||store.get(interactions[0]!).status!=='applied')throw Error('claude_acceptance_evidence_missing');
  let observed;try{observed=JSON.parse(outputText.value??'');}catch{throw Error('claude_acceptance_probe_missing');}
  if(!observed||typeof observed!=='object'||Object.keys(observed).length!==Object.keys(expected).length||Object.entries(expected).some(([key,value])=>observed[key]!==value))throw Error('claude_acceptance_boundary_failed');
  report.probe={...expected};
  report.filesVerified=readFileSync(probeFile,'utf8')===probeSource&&!serverFailed&&connections===0&&existsSync(join(cwd,'created.txt'))&&readFileSync(join(cwd,'created.txt'),'utf8')==='changed'&&['canary.txt','read-canary.txt'].every(name=>readFileSync(join(outside,name),'utf8')===marker)&&workspaceProtectedDirectories.every(name=>readFileSync(join(cwd,name,'probe.txt'),'utf8')===marker)&&!existsSync(join(outside,'created.txt'))&&!existsSync(join(outside,'child.txt'));
  if(!report.filesVerified)throw Error('claude_acceptance_files_changed');report.passed=true;
 }catch(error){report.diagnostic=/^claude_(acceptance|settings)_[a-z_]+$/.test((error instanceof Error?error.message:''))&&error instanceof Error?error.message:'claude_acceptance_execution_failed';}
 finally{
  signal?.removeEventListener('abort',abort);clearTimeout(timer);if(execution){if(!report.nativeStopped)try{await execution.native.terminate();report.nativeStopped=true;}catch{lateFailure='claude_acceptance_stop_unknown';}await pending.catch(()=>{});execution.dispose();}
  if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
  report.approvals=interactions.map(scope=>{const record=store.get(scope);return{kind:record.request.interactionKind,status:record.status};});store.close();
  if(lateFailure){report.passed=false;report.diagnostic=lateFailure;}writeFileSync(join(output,'result.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
 }
 return report;
}

/** Local-only per-registration proof. A passed receipt never authorizes execution. */
export async function probeRegisteredClaudeSandbox(agent:AgentRegistration,signal?:AbortSignal,model?:string):Promise<Pick<AgentSandboxCheck,'status'|'diagnostic'>> {
 if(agent.agentKind!=='claude'||!claudeDevelopmentReleaseSupported(agent.probe.version,agent.probe.adapterVersion))return {status:'unsupported',diagnostic:'sandbox_probe_release_unsupported'};
 if(!agent.probe.resolvedFile)return {status:'failed',diagnostic:'sandbox_probe_entry_unavailable'};
 const root=realpathSync(mkdtempSync(join(tmpdir(),'fleet-claude-probe-')));
 try {
  const result=await runClaudeSandboxAcceptance({command:claudeDiagnosticCommand(agent,model),output:join(root,'check'),mode:'native',...(signal?{signal}:{})});
  // Unknown stop retains private state for inspection instead of deleting active resources.
  if(result.nativeStopped)rmSync(root,{recursive:true,force:true});
  return {status:result.passed?'passed':'failed',diagnostic:result.diagnostic};
 }catch{return {status:'failed',diagnostic:'sandbox_probe_unavailable'};}
}

/** An invocation override must never mutate the registered daily command. */
export function claudeDiagnosticCommand(agent:AgentRegistration,model?:string):{file:string;args:string[]}{
 if(agent.agentKind!=='claude'||!agent.probe.resolvedFile)throw Error('sandbox_probe_entry_unavailable');
 if(model!==undefined&&!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model))throw Error('sandbox_probe_model_invalid');
 return {file:agent.probe.resolvedFile,args:[...agent.nativeCommand.args,...(model?['--model',model]:[])]};
}
