import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,resolve,parse} from 'node:path';

export interface RuntimeReadRoot {path:string;kind:'file'|'directory';identity:string}
function inspect(path:string):RuntimeReadRoot {
  const stat=lstatSync(path,{bigint:true});
  if(stat.isSymbolicLink()||(!stat.isFile()&&!stat.isDirectory())||(stat.isFile()&&stat.nlink!==1n))throw Error('invalid_runtime_read_root');
  const canonical=realpathSync(path);
  const identity=stat.isFile()?[stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs]:[stat.dev,stat.ino,stat.mode];
  return {path:canonical,kind:stat.isFile()?'file':'directory',identity:identity.join(':')};
}
/** Explicit local owner paths only. Does not infer permissions from the environment. */
export function pinRuntimeReadRoots(paths:readonly string[]):RuntimeReadRoot[] {
  if(!Array.isArray(paths)||paths.length>32)throw Error('invalid_runtime_read_roots');
  try{
    const roots=paths.map(path=>{
      if(typeof path!=='string'||!isAbsolute(path)||path.length>4096||/[\x00-\x1f\x7f]/.test(path)||path.split(process.platform==='win32'?/[\\/]/:/\//).includes('..'))throw Error();
      const absolute=resolve(path),volume=parse(absolute).root;if(absolute===volume)throw Error();
      if(process.platform==='win32'&&absolute.slice(volume.length).split(/[\\/]/).some(part=>/[:<>"|?*]/.test(part)||/[. ]$/.test(part)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))throw Error();
      const root=inspect(absolute);if(root.path===parse(root.path).root)throw Error();return root;
    });
    const unique=new Map(roots.map(root=>[root.path,root]));
    return [...unique.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  }catch{throw Error('invalid_runtime_read_roots');}
}
export function runtimeReadRootCurrent(root:RuntimeReadRoot):boolean {
  try{const current=inspect(root.path);return current.path===root.path&&current.kind===root.kind&&current.identity===root.identity;}catch{return false;}
}
export function runtimeReadSummary(roots:readonly RuntimeReadRoot[]) {
  return {count:roots.length,status:roots.length===0?'empty' as const:roots.every(runtimeReadRootCurrent)?'current' as const:'changed' as const};
}
/** Validate a saved local grant without replacing its identity with today's file. */
export function requireRuntimeReadRoots(value:unknown):RuntimeReadRoot[] {
  if(!Array.isArray(value)||value.length>32||value.some(root=>!root||typeof root!=='object'||Array.isArray(root)||Object.keys(root).length!==3||
    !Object.hasOwn(root,'path')||!Object.hasOwn(root,'kind')||!Object.hasOwn(root,'identity')||typeof root.path!=='string'||
    !['file','directory'].includes(root.kind)||typeof root.identity!=='string'||root.identity.length>256))throw Error('invalid_runtime_read_snapshot');
  let current:RuntimeReadRoot[];
  try{current=pinRuntimeReadRoots(value.map(root=>root.path));}catch{throw Error('runtime_read_roots_changed');}
  if(current.length!==value.length||current.some((root,index)=>root.path!==value[index].path||root.kind!==value[index].kind||root.identity!==value[index].identity))throw Error('runtime_read_roots_changed');
  return current;
}
