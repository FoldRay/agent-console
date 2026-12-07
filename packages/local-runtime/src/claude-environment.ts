import {accessSync,constants,readFileSync,realpathSync,statSync} from 'node:fs';
import {delimiter,isAbsolute,join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execute=promisify(execFile);
type Check={id:string;status:'pass'|'fail';code:string;nextAction:string|null};
interface Options {
  platform?:NodeJS.Platform;
  find?:(name:string)=>string|null;
  run?:(file:string,args:string[])=>Promise<void>;
  restriction?:()=>string;
}
function executable(name:string):string|null {
  // Use the daemon's environment, never source shell startup files or execute a shell.
  for(const directory of (process.env.PATH??'').split(delimiter))if(isAbsolute(directory))try{
    const path=realpathSync(join(directory,name));if(!statSync(path).isFile())continue;accessSync(path,constants.X_OK);return path;
  }catch{}
  return null;
}
/** Prerequisites only: no model, native account probe, registration change or security repair. */
export async function inspectClaudeEnvironment(agentKind:string,options:Options={}) {
  const platform=options.platform??process.platform,checks:Check[]=[];
  const base={scope:'agent_environment' as const,platform,agentKind,modelCalled:false as const,securityChanged:false as const,sandboxVerified:false as const};
  if(agentKind!=='claude'||platform!=='linux')return {...base,status:'not_applicable' as const,checks};
  const find=options.find??executable;
  const bwrap=find('bwrap'),socat=find('socat');
  for(const [name,path] of [['bwrap',bwrap],['socat',socat]] as const)checks.push({id:name,status:path?'pass':'fail',code:path?'dependency_found':'dependency_missing',nextAction:path?null:`后台进程找不到 ${name}。请管理员安装 ${name==='bwrap'?'bubblewrap':name}，确认后台服务的 PATH 包含安装目录，然后重新检查；不需要修改 Claude 账号。`});
  if(bwrap){
    const truth=find('true');
    if(!truth)checks.push({id:'namespace',status:'fail',code:'namespace_probe_unavailable',nextAction:'后台进程找不到系统 true 命令；检查服务 PATH 后重试。'});
    else try{
      await (options.run??(async(file,args)=>{await execute(file,args,{timeout:3000,maxBuffer:8192,killSignal:'SIGKILL',windowsHide:true});}))(bwrap,['--unshare-user','--unshare-net','--ro-bind','/','/',truth]);
      checks.push({id:'namespace',status:'pass',code:'namespace_probe_passed',nextAction:null});
    }catch{
      let restricted=false;try{restricted=(options.restriction??(()=>readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns','utf8')))().trim()==='1';}catch{}
      checks.push({id:'namespace',status:'fail',code:'namespace_probe_failed',nextAction:restricted?'系统命名空间探针失败，且已启用 AppArmor 用户命名空间限制。请管理员检查 bwrap 审计日志，按官方 Linux 指引配置专用规则；不要关闭全局限制。':'系统命名空间探针失败。请管理员检查容器或主机的用户及网络命名空间权限，再重试。'});
    }
  }
  return {...base,status:checks.every(c=>c.status==='pass')?'prerequisites_available' as const:'action_required' as const,checks,guide:'https://code.claude.com/docs/en/sandboxing#set-up-linux-and-wsl2'};
}
