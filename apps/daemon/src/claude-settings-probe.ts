import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {claudeDevelopmentSettings,readClaudeDevelopmentSettings} from '@agent-console/adapters';
import {spawnJsonProcess,requireRuntimeReadRoots} from '@agent-console/local-runtime';
import type {RuntimeReadRoot} from '@agent-console/local-runtime';

/** Configuration evidence only. Never stores a sandbox pass or authorizes a registration. */
export async function probeClaudeDevelopmentSettings(command:{file:string;args:string[]},runtimeReadRoots:readonly RuntimeReadRoot[]=[],timeoutMs=15000){
  if(!isAbsolute(command.file)||!Array.isArray(command.args)||command.args.some(arg=>typeof arg!=='string')||!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>30000)throw Error('invalid_claude_settings_probe');
  const reads=requireRuntimeReadRoots(runtimeReadRoots);
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'fleet-claude-settings-'))),expected=claudeDevelopmentSettings(cwd,reads.map(root=>root.path));
  let exitObservation:{code:number|null;signal:string|null;forced:boolean}|null=null;
  let native:ReturnType<typeof spawnJsonProcess>|undefined,stopped=true,checks:Record<string,boolean>|null=null,diagnostic:string|null=null;
  try{
    requireRuntimeReadRoots(reads);
    native=spawnJsonProcess(command.file,[...command.args,'--disable-slash-commands','-p','--input-format','stream-json','--output-format','stream-json','--verbose','--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--settings',JSON.stringify(expected)],cwd);
    stopped=false;
    const result=await readClaudeDevelopmentSettings(native,expected,timeoutMs);checks=result.checks;
    if(!result.passed)diagnostic='claude_settings_policy_conflict';
  }catch(error){
    const reason=error instanceof Error?error.message:'';
    diagnostic=['claude_settings_unexpected_message','claude_settings_response_mismatch','claude_settings_request_failed','claude_settings_response_missing','claude_settings_timeout','runtime_read_roots_changed'].includes(reason)?reason:'claude_settings_unavailable';
  }finally{
    if(native){native.endInput();try{const exit=await native.wait(2000);exitObservation={code:exit.code,signal:exit.signal,forced:false};stopped=true;if(exit.code!==0||exit.signal!==null)diagnostic='claude_settings_native_exit_failed';}
      catch{try{const exit=await native.terminate();exitObservation={code:exit.code,signal:exit.signal,forced:true};stopped=true;if(exit.code!==0&&!(exit.code===null&&['SIGTERM','SIGKILL'].includes(exit.signal??'')))diagnostic='claude_settings_native_exit_failed';}catch{diagnostic='claude_settings_stop_unknown';}}}
    if(stopped)try{rmSync(cwd,{recursive:true,force:true});}catch{diagnostic='claude_settings_cleanup_failed';}
  }
  return {scope:'claude_effective_settings_v1' as const,passed:diagnostic===null,checks,diagnostic,stopped,exitObservation,modelTurnStarted:false,sandboxVerified:false};
}
