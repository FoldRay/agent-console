import {realpathSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import { randomUUID } from 'node:crypto';
import { CodexBridge, ClaudeBridge, createClaudePermissionChannel, denyPermission, codexRestrictedPermissionArgs,claudeReadDenyPaths,readClaudeDevelopmentSettings } from '@agent-console/adapters';
import type { BridgeOptions, LocalBridge } from '@agent-console/adapters';
import { spawnJsonProcess, createWorkspaceToolPolicy, requireRuntimeReadRoots, runtimeReadRootCurrent, pinRuntimeReadRoots } from '@agent-console/local-runtime';
import type {RuntimeReadRoot} from '@agent-console/local-runtime';
import {parseSessionResume,effectiveToolProfile} from '@agent-console/contracts';

export async function createLocalExecution(kind: 'codex' | 'claude', command: { file: string; args: string[] }, directory: string, timeoutMs: number, options: BridgeOptions, runtimeReadRoots: readonly RuntimeReadRoot[] = []) {
  const development=effectiveToolProfile(options.toolProfile)==='workspace_development_v1';
  if(development&&(!options.allowCommand||kind==='claude'&&!options.allowReadPath))throw new Error('development_policy_required');
  if(options.resume){parseSessionResume(options.resume);if(options.resume.priorAttemptId===options.scope.attemptId)throw new Error('resume_attempt_reused');}
  let dispose = () => {};
  let args: readonly string[] = CodexBridge.stdioArgs;
  const permissionProfile = kind==='codex'&&development?'fleet_'+randomUUID().replaceAll('-', ''):undefined;
  const reads=requireRuntimeReadRoots(runtimeReadRoots);
  if(reads.length&&!development)throw Error('runtime_read_profile_unsupported');
  // Native environment setup may re-exec the selected entry inside its own sandbox.
  // Pin only that file, and spawn its canonical path so a symlink alias cannot diverge.
  const entry=permissionProfile?pinRuntimeReadRoots([realpathSync(command.file)])[0]:undefined;
  let scratch:RuntimeReadRoot|undefined;
  let claudeSettings:Awaited<ReturnType<typeof createClaudePermissionChannel>>['developmentSettings'];
  const readsCurrent=()=>{
    try{return reads.every(runtimeReadRootCurrent)&&(!entry||runtimeReadRootCurrent(entry))&&(!scratch||runtimeReadRootCurrent(scratch))&&(!claudeSettings||JSON.stringify(claudeReadDenyPaths())===JSON.stringify(claudeSettings.sandbox.filesystem.denyRead));}catch{return false;}
  };
  const boundary=createWorkspaceToolPolicy(options.cwd,{toolProfile:'workspace_development_v1'}),provided=options;
  options={...provided,allowPath:path=>readsCurrent()&&boundary.allowWrite(path)&&provided.allowPath(path),
    ...(provided.allowReadPath?{allowReadPath:(path:string)=>readsCurrent()&&boundary.allowRead(path)&&provided.allowReadPath!(path)}:{}),
    ...(provided.allowCommand?{allowCommand:(command:string,cwd:string)=>readsCurrent()&&boundary.allowCommand(command,cwd)&&provided.allowCommand!(command,cwd)}:{})};
  let claude: ClaudeBridge | undefined;
  const session = options.resume?.nativeSessionId ?? randomUUID();
  let native:ReturnType<typeof spawnJsonProcess>|undefined,scratchDirectory:string|undefined,stopped=true,scratchRecorded=false;
  const scratchRecord=join(directory,`${kind}-scratch.json`);
  const cleanupScratch=()=>{if(stopped&&scratchDirectory){rmSync(scratchDirectory,{recursive:true,force:true});scratchDirectory=undefined;if(scratchRecorded)rmSync(scratchRecord,{force:true});}};
  try {
  if(options.resume&&kind==='claude')ClaudeBridge.validateResumeSession(session);
  if(development){
    // A private per-attempt temp root supports standard toolchains without opening shared /tmp.
    scratchDirectory=realpathSync(mkdtempSync(join(kind==='claude'&&process.platform!=='win32'?'/tmp':tmpdir(),kind==='claude'?'fleet-cc-':'fleet-cx-')));
    writeFileSync(scratchRecord,JSON.stringify({directory:scratchDirectory}),{mode:0o600,flag:'wx'});scratchRecorded=true;
    scratch=pinRuntimeReadRoots([scratchDirectory])[0];
    dispose=cleanupScratch;
  }
  if(permissionProfile)args=[...args,...codexRestrictedPermissionArgs(permissionProfile,options.cwd,reads.map(root=>root.path).concat(entry?[entry.path]:[]),scratchDirectory)];
  if (kind === 'claude') {
    const channel = await createClaudePermissionChannel(directory, timeoutMs, async value => claude ? await claude.requestPermission(value) : denyPermission(), options.readSkill ? value => { if (!claude) throw new Error('skill_read_unavailable'); return claude.readSkill(value); } : undefined, options.toolProfile,development?{cwd:options.cwd,runtimeReadPaths:reads.map(root=>root.path),...(scratchDirectory?{scratchDirectory}:{})}:undefined);
    claudeSettings=channel.developmentSettings;
    dispose = ()=>{channel.close();cleanupScratch();};
    args = ClaudeBridge.args(session, channel.settings, channel.mcpConfig, !!options.readSkill, !!options.resume, options.toolProfile);
  }
    requireRuntimeReadRoots(reads);
    if(entry)requireRuntimeReadRoots([entry]);
    const spawned = spawnJsonProcess(entry?.path??command.file, [...command.args, ...args], options.cwd,
      scratchDirectory?{TMPDIR:scratchDirectory,TMP:scratchDirectory,TEMP:scratchDirectory,...(kind==='claude'?{CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR:'1',CLAUDE_CODE_TMPDIR:scratchDirectory}:{})}:undefined);
    stopped=false;
    native={...spawned,async wait(ms:number){const result=await spawned.wait(ms);stopped=true;return result;},async terminate(){const result=await spawned.terminate();stopped=true;return result;}};
    const nativeProcess=native;
    if(kind==='claude'&&development){
      const checked=await readClaudeDevelopmentSettings(nativeProcess,claudeSettings!,Math.min(timeoutMs,15000),'fleet_permission');
      if(!checked.passed)throw Error('claude_settings_policy_conflict');
      requireRuntimeReadRoots(reads);
    }
    const claudeTransport=development?{...nativeProcess,sendPrompt(prompt:string){nativeProcess.send({type:'user',session_id:session,message:{role:'user',content:prompt},parent_tool_use_id:null});nativeProcess.endInput();}}:nativeProcess;
    const bridge: LocalBridge = kind === 'claude' ? (claude = new ClaudeBridge(claudeTransport, options, session)) : new CodexBridge(native, options, permissionProfile);
    return { native, bridge, dispose };
  } catch (error) { try{await native?.terminate();}finally{dispose();cleanupScratch();}throw error; }
}
