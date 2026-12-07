import {realpathSync,openSync,fstatSync,readSync,closeSync,lstatSync,constants} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
/** Reads the fixed result file only; neither remote filenames nor symlink traversal are accepted. */
export function readTaskResult(directory:string){
  const root=realpathSync(directory),file=join(root,'result.md');
  if(root!==resolve(directory))throw new Error('artifact_workspace_changed');
  const before=lstatSync(file);
  if(before.isSymbolicLink()||dirname(realpathSync(file))!==root)throw new Error('artifact_path_invalid');
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    const info=fstatSync(fd);if(!info.isFile()||info.dev!==before.dev||info.ino!==before.ino||info.size>262144)throw new Error('artifact_limit');
    const data=Buffer.alloc(info.size);if(readSync(fd,data,0,data.length,0)!==data.length)throw new Error('artifact_changed');
    return {name:'result.md',text:data.toString('utf8'),bytes:data.length};
  }finally{closeSync(fd);}
}
