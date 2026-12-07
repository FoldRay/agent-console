import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,basename,join,resolve} from 'node:path';
import {parseExecutionHistoryRelease,HostControlError} from '@agent-console/contracts';
import type {ExecutionHistoryRelease,ExecutionHistoryStatus} from '@agent-console/contracts';
type Stream='events'|'control'|'approval';
interface RetiredSource {receipt:ExecutionHistoryRelease;sourceDirectory:string;sourcePid:number;requestedAt:number;releasedAt:number|null;state:'pending'|'released';error:string|null;nextTick:number}
function canonical(v:unknown):unknown {if(Array.isArray(v))return v.map(canonical);if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,x])=>[k,canonical(x)]));return v;}
export const historyDigest=(value:unknown)=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export function requireExitedSource(pid:number,confirmedExited=false):void {
 if(!Number.isSafeInteger(pid)||pid<1||pid===process.pid)throw new HostControlError('history_source_close_unconfirmed');
 try{process.kill(pid,0);}catch(error){const code=(error as NodeJS.ErrnoException).code;if(code==='ESRCH'||code==='EPERM')return;throw new HostControlError('history_source_close_unconfirmed');}
 if(!confirmedExited)throw new HostControlError('history_source_close_unconfirmed');
}
export function cleanupHostScratch(stateDirectory:string):void {
 for(const name of ['codex-scratch.json','claude-scratch.json']){
  const recordPath=join(stateDirectory,name);
  if(!existsSync(recordPath))continue;
  try{
   const stat=lstatSync(recordPath);if(!stat.isFile()||stat.isSymbolicLink())continue;
   const parsed=JSON.parse(readFileSync(recordPath,'utf8')) as {directory?:unknown};
   const directory=typeof parsed?.directory==='string'?parsed.directory:'';
   if(directory&&/^fleet-c[cx]-[A-Za-z0-9_-]+$/.test(basename(directory))){
    const allowedRoots=new Set([resolve(tmpdir()),resolve('/tmp')]);
    try{allowedRoots.add(realpathSync(tmpdir()));}catch{}
    try{allowedRoots.add(realpathSync('/tmp'));}catch{}
    if(allowedRoots.has(dirname(resolve(directory)))&&existsSync(directory)&&!lstatSync(directory).isSymbolicLink()){
     rmSync(directory,{recursive:true,force:true});
    }
   }
   rmSync(recordPath,{force:true});
  }catch{}
 }
}
/** Only the private execution sibling of a managed task tree is a source directory. */
export function checkHistoryDirectory(dataDirectory:string,directory:string):void {
 const root=join(resolve(dataDirectory),'task-workspaces'),container=dirname(directory);
 if(dirname(container)!==root||!/^[a-f0-9-]{36}$/.test(basename(container))||!/^execution(?:-[A-Za-z0-9._:%-]+)?$/.test(basename(directory)))throw new HostControlError('history_source_path_invalid');
 for(const path of [resolve(dataDirectory),root,container,directory]){
  const stat=lstatSync(path);if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync(path)!==path)throw new HostControlError('history_source_path_invalid');
 }
}
/** Payload expiry retains row identities, ACKs, independent stop facts and conflict receipts. */
export class ExecutionHistoryStore {
 private db:DatabaseSync;
 constructor(db:DatabaseSync){this.db=db;db.exec(`CREATE TABLE IF NOT EXISTS host_history_releases(host_id TEXT PRIMARY KEY,record TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS host_expired_payloads(host_id TEXT NOT NULL,stream TEXT NOT NULL,seq INTEGER NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(host_id,stream,seq));`);}
 get(hostId:string):RetiredSource|null {const row=this.db.prepare('SELECT record FROM host_history_releases WHERE host_id=?').get(hostId);return row?JSON.parse(String(row.record)):null;}
 private save(hostId:string,r:RetiredSource){this.db.prepare('INSERT INTO host_history_releases VALUES(?,?) ON CONFLICT(host_id) DO UPDATE SET record=excluded.record').run(hostId,JSON.stringify(r));}
 summary(hostId:string):ExecutionHistoryStatus|null {const r=this.get(hostId);return r?{scope:r.receipt.scope,state:r.state,requestedAt:r.requestedAt,releasedAt:r.releasedAt,error:r.error}:null;}
 assertReadable(hostId:string):void {if(this.get(hostId))throw new HostControlError('execution_history_expired');}
 matches(hostId:string,stream:Stream,seq:number,value:unknown):boolean {const row=this.db.prepare('SELECT digest FROM host_expired_payloads WHERE host_id=? AND stream=? AND seq=?').get(hostId,stream,seq);return row?.digest===historyDigest(value);}
 begin(value:ExecutionHistoryRelease,sourceDirectory:string,sourcePid:number,now=Date.now()):ExecutionHistoryStatus {
  if(!this.db.isTransaction)throw new HostControlError('history_release_transaction_required');
  const receipt=parseExecutionHistoryRelease(value),id=receipt.scope.hostInstanceId,prior=this.get(id);
  if(prior){if(historyDigest(prior.receipt)!==historyDigest(receipt))throw new HostControlError('history_release_conflict');return this.summary(id)!;}
  this.save(id,{receipt,sourceDirectory,sourcePid,requestedAt:now,releasedAt:null,state:'pending',error:null,nextTick:now});return this.summary(id)!;
 }
 tick(dataDirectory:string,now=Date.now()):void {
  const row=this.db.prepare("SELECT host_id FROM host_history_releases WHERE json_extract(record,'$.state')='pending' AND json_extract(record,'$.nextTick')<=? ORDER BY json_extract(record,'$.nextTick'),host_id LIMIT 1").get(now);if(!row)return;
  const id=String(row.host_id);let r=this.get(id)!;
  try {
   requireExitedSource(r.sourcePid,!existsSync(join(r.sourceDirectory,'host-control.json')));checkHistoryDirectory(dataDirectory,r.sourceDirectory);
   this.db.exec('BEGIN IMMEDIATE');let remaining=false;
   for(const [stream,table,column,seq] of [['events','received_events','payload','host_seq'],['control','host_control_evidence_copy','record','seq'],['approval','host_approval_evidence_copy','record','seq']] as const){
    const rows=this.db.prepare(`SELECT ${seq} AS seq,${column} AS payload FROM ${table} WHERE host_id=? AND ${column}<>'null' ORDER BY ${seq} LIMIT 64`).all(id);
    for(const value of rows){this.db.prepare('INSERT INTO host_expired_payloads VALUES(?,?,?,?)').run(id,stream,value.seq!,historyDigest(JSON.parse(String(value.payload))));this.db.prepare(`UPDATE ${table} SET ${column}='null' WHERE host_id=? AND ${seq}=?`).run(id,value.seq!);}
    remaining ||= !!this.db.prepare(`SELECT 1 FROM ${table} WHERE host_id=? AND ${column}<>'null' LIMIT 1`).get(id);
   }
   r.error=null;r.nextTick=remaining?now+1000:now;this.save(id,r);this.db.exec('COMMIT');
   if(remaining)return;
   // Tombstone and all conflict receipts commit before any filesystem effect.
   this.db.exec('BEGIN IMMEDIATE');requireExitedSource(r.sourcePid,!existsSync(join(r.sourceDirectory,'host-control.json')));
   for(const name of ['events.sqlite','events.sqlite-wal','events.sqlite-shm','approvals.sqlite','approvals.sqlite-wal','approvals.sqlite-shm']){checkHistoryDirectory(dataDirectory,r.sourceDirectory);rmSync(join(r.sourceDirectory,name),{force:true});}
   cleanupHostScratch(r.sourceDirectory);
   r.state='released';r.releasedAt=now;r.error=null;this.save(id,r);this.db.exec('COMMIT');
  }catch(error){
   if(this.db.isTransaction)this.db.exec('ROLLBACK');r=this.get(id)!;
   r.error=error instanceof Error&&/^[a-z_]{1,80}$/.test(error.message)?error.message:'history_cleanup_failed';r.nextTick=now+60000;this.save(id,r);
  }
 }
}
