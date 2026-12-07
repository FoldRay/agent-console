import {constants,lstatSync,statSync,realpathSync,readdirSync,mkdirSync,openSync,closeSync,fstatSync,readFileSync,readSync,writeFileSync,copyFileSync,chmodSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {WorkspaceError} from './workspace-store.ts';
import type {WorkspaceGrant,WorkspaceStore,TaskWorkspace} from './workspace-store.ts';
const limits={files:2048,directories:4096,depth:64,fileBytes:16*1024*1024,totalBytes:128*1024*1024};
const fileId=(path:string)=>{const s=statSync(path,{bigint:true});return `${s.dev}:${s.ino}`;};
const fingerprint=(s:NonNullable<ReturnType<typeof statSync>>)=>`${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`;
function directory(path:string){const s=lstatSync(path);if(!s.isDirectory()||s.isSymbolicLink()||realpathSync(path)!==path)throw new WorkspaceError('workspace_path_changed');}
function name(part:string){if(!part||part==='.'||part==='..'||part.toLowerCase()==='.git'||/[<>:"|?*\\\x00-\x1f]/.test(part)||/[. ]$/.test(part)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))throw new WorkspaceError('snapshot_path_unsupported');}
interface SourceFile {path:string;bytes:number;executable:boolean;fingerprint:string}
interface SourceDirectory {path:string;fingerprint:string}
interface SourceTree {files:SourceFile[];directories:SourceDirectory[]}
interface SnapshotManifest {protocolVersion:1;taskId:string;workspaceId:string;snapshotId:string;directories:string[];files:{path:string;bytes:number;executable:boolean;sha256:string}[]}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Match both repository directories and linked worktree files. Git still validates the root at registration. */
export function workspaceSourceKind(path: string): 'git' | 'directory' {
  return readdirSync(path).some(part => part.toLowerCase() === '.git') ? 'git' : 'directory';
}
/** Plain directories retain a frozen input copy, separate from the mutable execution tree. */
export class DirectoryWorkspaceManager {
 private root:string;private store:WorkspaceStore;private signal:AbortSignal|undefined;
 constructor(root:string,store:WorkspaceStore,signal?:AbortSignal){this.root=root;this.store=store;this.signal=signal;}
 private active(){if(this.signal?.aborted)throw new WorkspaceError('daemon_stopping');}
 private source(grant:WorkspaceGrant){directory(grant.repository);if(grant.kind!=='directory'||grant.commonDirectory!==null||fileId(grant.repository)!==grant.identity)throw new WorkspaceError('repository_identity_changed');}
 register(workspaceId:string,path:string){
  directory(path);if(workspaceSourceKind(path)==='git')throw new WorkspaceError('directory_workspace_contains_git');
  return this.store.register({kind:'directory',workspaceId,repository:path,commonDirectory:null,identity:fileId(path),enabled:true});
 }
 private scan(grant:WorkspaceGrant):SourceTree {
  this.active();this.source(grant);const tree:SourceTree={files:[],directories:[]};let bytes=0;
  const visit=(part:string,depth:number)=>{
   this.active();if(depth>limits.depth)throw new WorkspaceError('snapshot_limit');const path=join(grant.repository,part);directory(path);tree.directories.push({path:part,fingerprint:fingerprint(statSync(path))});if(tree.directories.length>limits.directories)throw new WorkspaceError('snapshot_limit');
   for(const item of readdirSync(path).sort()){
    name(item);const child=part?part+'/'+item:item;if(child.length>1024)throw new WorkspaceError('snapshot_limit');const target=join(grant.repository,child),s=lstatSync(target);if(s.isSymbolicLink())throw new WorkspaceError('snapshot_link_unsupported');
    if(s.isDirectory()){visit(child,depth+1);continue;}if(!s.isFile())throw new WorkspaceError('snapshot_file_unsupported');
    bytes+=s.size;if(s.size>limits.fileBytes||bytes>limits.totalBytes||tree.files.length>=limits.files)throw new WorkspaceError('snapshot_limit');
    tree.files.push({path:child,bytes:s.size,executable:!!(s.mode&0o100),fingerprint:fingerprint(s)});
   }
  };visit('',0);return tree;
 }
 private container(task:TaskWorkspace){
  directory(this.root);const container=dirname(task.directory);
  if(dirname(container)!==this.root||!/^[a-f0-9-]{36}$/.test(container.slice(this.root.length+1))||task.directory!==join(container,'tree')||task.kind!=='directory'||!task.snapshotId||task.baseCommit!==null)throw new WorkspaceError('workspace_path_changed');return container;
 }
 private readPrivate(path:string,maximum:number){const s=lstatSync(path);if(!s.isFile()||s.isSymbolicLink()||s.size>maximum)throw new WorkspaceError('workspace_completion_unconfirmed');return JSON.parse(readFileSync(path,'utf8'));}
 verify(task:TaskWorkspace,grant:WorkspaceGrant){
  const container=this.container(task),input=join(container,'input');directory(container);directory(task.directory);directory(input);
  const marker=this.readPrivate(join(container,'prepared.json'),16384),manifest=this.readPrivate(join(container,'snapshot.json'),8*1024*1024) as SnapshotManifest;
  if(marker.protocolVersion!==2||marker.kind!=='directory'||marker.taskId!==task.taskId||marker.workspaceId!==task.workspaceId||marker.snapshotId!==task.snapshotId||marker.sourceIdentity!==grant.identity||marker.sourceDirectory!==grant.repository||marker.directory!==task.directory||marker.directoryIdentity!==fileId(task.directory)||marker.inputIdentity!==fileId(input)||marker.manifestDigest!==digest(manifest)||manifest.taskId!==task.taskId||manifest.workspaceId!==task.workspaceId||manifest.snapshotId!==task.snapshotId)throw new WorkspaceError('workspace_completion_unconfirmed');
 }
 async prepare(grant:WorkspaceGrant,taskId:string,sourceRef:string,prior:TaskWorkspace|null){
  if(sourceRef!=='HEAD')throw new WorkspaceError('directory_source_ref_unsupported');this.source(grant);
  let task=prior??this.store.plan({kind:'directory',snapshotId:randomUUID(),taskId,workspaceId:grant.workspaceId,sourceRef,baseCommit:null,directory:join(this.root,randomUUID(),'tree'),phase:'planned',diagnostic:null,gitDirectory:null});
  if(task.phase==='needs_attention')return task;
  try{
   if(task.phase==='planned'){
    const source=this.scan(grant);task=this.store.transition(taskId,'creating');const container=this.container(task),input=join(container,'input');mkdirSync(container,{mode:0o700});mkdirSync(input,{mode:0o700});mkdirSync(task.directory,{mode:0o700});
    for(const dir of source.directories)if(dir.path){mkdirSync(join(input,dir.path),{mode:0o700});mkdirSync(join(task.directory,dir.path),{mode:0o700});}
    const files:SnapshotManifest['files']=[];
    for(const file of source.files){
     await yieldTurn();this.active();this.source(grant);const sourcePath=join(grant.repository,file.path);directory(dirname(sourcePath));
     const fd=openSync(sourcePath,constants.O_RDONLY|(constants.O_NOFOLLOW??0));let contents:Buffer;
     try{const before=fstatSync(fd);if(!before.isFile()||fingerprint(before)!==file.fingerprint)throw new WorkspaceError('snapshot_source_changed');const buffer=Buffer.alloc(file.bytes+1);let size=0;while(size<buffer.length){const n=readSync(fd,buffer,size,buffer.length-size,null);if(!n)break;size+=n;}contents=buffer.subarray(0,size);if(contents.length!==file.bytes||fingerprint(fstatSync(fd))!==file.fingerprint)throw new WorkspaceError('snapshot_source_changed');}finally{closeSync(fd);}
     const target=join(input,file.path),mode=file.executable?0o700:0o600;writeFileSync(target,contents,{flag:'wx',mode,flush:true});copyFileSync(target,join(task.directory,file.path),constants.COPYFILE_EXCL);chmodSync(join(task.directory,file.path),mode);
     files.push({path:file.path,bytes:file.bytes,executable:file.executable,sha256:createHash('sha256').update(contents).digest('hex')});
    }
    if(JSON.stringify(this.scan(grant))!==JSON.stringify(source))throw new WorkspaceError('snapshot_source_changed');
    const manifest:SnapshotManifest={protocolVersion:1,taskId,workspaceId:grant.workspaceId,snapshotId:task.snapshotId!,directories:source.directories.map(d=>d.path),files};
    writeFileSync(join(container,'snapshot.json'),JSON.stringify(manifest),{flag:'wx',mode:0o600,flush:true});
    writeFileSync(join(container,'prepared.json'),JSON.stringify({protocolVersion:2,kind:'directory',taskId,workspaceId:grant.workspaceId,snapshotId:task.snapshotId,sourceIdentity:grant.identity,sourceDirectory:grant.repository,directory:task.directory,directoryIdentity:fileId(task.directory),inputIdentity:fileId(input),manifestDigest:digest(manifest)}),{flag:'wx',mode:0o600,flush:true});
   }
   this.verify(task,grant);this.active();if(!this.store.grant(grant.workspaceId).enabled)throw new WorkspaceError('workspace_disabled');return task.phase==='ready'?task:this.store.transition(taskId,'ready');
  }catch(error){if(error instanceof Error&&'code' in error&&String(error.code).startsWith('ERR_SQLITE'))throw error;return this.store.transition(taskId,'needs_attention',error instanceof WorkspaceError?error.message:'workspace_completion_unconfirmed');}
 }
 verifySource(grant:WorkspaceGrant){this.source(grant);}
}
