import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,parse,relative,resolve,sep,join,dirname,basename} from 'node:path';
import {effectiveToolProfile,workspaceProtectedDirectories} from '@agent-console/contracts';
import type {ToolProfile} from '@agent-console/contracts';

const metadata=new Set<string>(workspaceProtectedDirectories);
/** Request filtering only. Shell effects still require the native sandbox. */
export function createWorkspaceToolPolicy(directory:string,input:{toolProfile?:ToolProfile;allowedFiles?:readonly string[]}) {
  const cwd=resolve(directory),root=lstatSync(cwd,{bigint:true});
  if(!isAbsolute(directory)||cwd===parse(cwd).root||root.isSymbolicLink()||!root.isDirectory()||realpathSync(cwd)!==cwd)throw Error('invalid_workspace_grant');
  const development=effectiveToolProfile(input.toolProfile)==='workspace_development_v1';
  const sameRoot=()=>{
    try{const current=lstatSync(cwd,{bigint:true});return current.isDirectory()&&!current.isSymbolicLink()&&current.dev===root.dev&&current.ino===root.ino&&realpathSync(cwd)===cwd;}catch{return false;}
  };
  function target(path:string):{path:string;parts:string[]}|null {
    if(typeof path!=='string'||!path||path.length>4096||/[\x00-\x1f\x7f]/.test(path)||path.split(process.platform==='win32'?/[\\/]/:/\//).includes('..'))return null;
    let absolute=resolve(cwd,path),rel=relative(cwd,absolute);
    if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)){
      // OS-level ancestor aliases (e.g. macOS /var -> /private/var) can
      // name this exact root. Never resolve symlinks inside the workspace.
      let ancestor=absolute;const suffix:string[]=[];let matched=false;
      for(;;){
        try{const stat=lstatSync(ancestor);if(stat.isDirectory()&&!stat.isSymbolicLink()&&realpathSync(ancestor)===cwd){absolute=join(cwd,...suffix);matched=true;break;}}catch{}
        if(dirname(ancestor)===ancestor)break;suffix.unshift(basename(ancestor));ancestor=dirname(ancestor);
      }
      if(!matched)return null;rel=relative(cwd,absolute);
    }
    const parts=rel?rel.split(sep):[];
    if(process.platform==='win32'&&parts.some(p=>/[:<>"|?*]/.test(p)||/[. ]$/.test(p)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)))return null;
    return {path:absolute,parts};
  }
  function inspect(path:string,mode:'read'|'write'|'directory'):boolean {
    if(!sameRoot())return false;
    const result=target(path);if(!result)return false;
    if(!result.parts.length)return mode==='directory';
    if(mode!=='read'&&result.parts.some(part=>metadata.has(part.toLowerCase())))return false;
    let current=cwd;
    for(const [index,part] of result.parts.entries()){
      current=join(current,part);
      try{
        const stat=lstatSync(current,{bigint:true});
        if(stat.isSymbolicLink()||realpathSync(current)!==current)return false;
        const last=index===result.parts.length-1;
        if(!last||mode==='directory'){if(!stat.isDirectory())return false;}
        else if(!stat.isFile()||stat.nlink!==1n)return false;
      }catch(error){return mode==='write'&&(error as NodeJS.ErrnoException).code==='ENOENT';}
    }
    return true;
  }
  const allowed=new Set((input.allowedFiles??[]).map(path=>{
    const result=target(path);if(!result||!inspect(path,'write'))throw Error('invalid_workspace_grant');return result.path;
  }));
  return {
    cwd,
    allowWrite(path:string):boolean {const result=target(path);return !!result&&(development||allowed.has(result.path))&&inspect(path,'write');},
    allowRead(path:string):boolean {return development&&inspect(path,'read');},
    allowCommand(command:string,path:string):boolean {
      return development&&typeof command==='string'&&!!command.trim()&&typeof path==='string'&&!!path&&
        !/[\x00-\x1f\x7f]/.test(path)&&!path.split(process.platform==='win32'?/[\\/]/:/\//).includes('..')&&inspect(path,'directory');
    },
  };
}
