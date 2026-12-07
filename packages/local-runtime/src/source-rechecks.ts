import type {DatabaseSync} from 'node:sqlite';
import {parseHostScope,sameHostScope} from '@agent-console/contracts';
import type {HostScope,SourceRecheck} from '@agent-console/contracts';
const active=(r:SourceRecheck)=>r.state==='queued'||r.state==='reading';
/** Durable manual scans never reset the automatic source repair episode. */
export class SourceRechecks {
 private db:DatabaseSync;
 private changed:((hostId:string)=>void)|undefined;
 constructor(db:DatabaseSync,changed?:((hostId:string)=>void)){this.changed=changed;this.db=db;db.exec('CREATE TABLE IF NOT EXISTS source_rechecks(request_id TEXT PRIMARY KEY,host_id TEXT NOT NULL,record TEXT NOT NULL)');}
 get(requestId:string):SourceRecheck|null {const row=this.db.prepare('SELECT record FROM source_rechecks WHERE request_id=?').get(requestId);return row?JSON.parse(String(row.record)):null;}
 private save(r:SourceRecheck){const own=!this.db.isTransaction;if(own)this.db.exec('BEGIN IMMEDIATE');try{this.db.prepare('INSERT INTO source_rechecks VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET record=excluded.record').run(r.requestId,r.scope.hostInstanceId,JSON.stringify(r));this.changed?.(r.scope.hostInstanceId);if(own)this.db.exec('COMMIT');}catch(error){if(own)this.db.exec('ROLLBACK');throw error;}}
 request(scope:HostScope,requestId:string,now=Date.now()):SourceRecheck {
  scope=parseHostScope(scope);if(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId))throw Error('invalid_recheck_request');
  this.db.exec('BEGIN IMMEDIATE');try{
   const old=this.get(requestId);if(old){if(!sameHostScope(old.scope,scope))throw Error('recheck_request_conflict');this.db.exec('COMMIT');return old;}
   const rows=this.db.prepare('SELECT record FROM source_rechecks WHERE host_id=?').all(scope.hostInstanceId);
   for(const row of rows){const r=JSON.parse(String(row.record)) as SourceRecheck;if(active(r)){
    if(now>=r.deadline){r.state='failed';r.finishedAt=now;r.diagnostic='source_unavailable';this.save(r);}else throw Error('recheck_already_active');
   }}
   const r:SourceRecheck={protocolVersion:1,requestId,scope,state:'queued',requestedAt:now,deadline:now+600000,nextRetryAt:now,failures:0,scannedThroughSeq:0,sourceThroughSeq:null,receivedThroughSeq:0,diagnostic:null,finishedAt:null};
   this.save(r);this.db.exec('COMMIT');return r;
  }catch(error){this.db.exec('ROLLBACK');throw error;}
 }
 due(now=Date.now()):SourceRecheck[]{
  const result:SourceRecheck[]=[];
  for(const row of this.db.prepare("SELECT record FROM source_rechecks WHERE json_extract(record,'$.state') IN ('queued','reading') ORDER BY json_extract(record,'$.nextRetryAt'),rowid").all()){
   const r=JSON.parse(String(row.record)) as SourceRecheck;
   if(now>=r.deadline){r.state='failed';r.finishedAt=now;r.diagnostic='source_unavailable';this.save(r);continue;}
   if(result.length<4&&now>=r.nextRetryAt){r.state='reading';r.nextRetryAt=now+1000;this.save(r);result.push(r);}
  }
  return result;
 }
 progress(requestId:string,afterSeq:number,nextSeq:number,lastSeq:number,receivedThroughSeq:number,loss:boolean,now=Date.now()):SourceRecheck {
  const r=this.get(requestId);if(!r||!active(r)||r.scannedThroughSeq!==afterSeq)throw Error('stale_source_recheck');
  if(![afterSeq,nextSeq,lastSeq,receivedThroughSeq].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=10000)||nextSeq<afterSeq||lastSeq<nextSeq||receivedThroughSeq>lastSeq||r.sourceThroughSeq!==null&&lastSeq<r.sourceThroughSeq)throw Error('invalid_recheck_window');
  r.scannedThroughSeq=nextSeq;r.sourceThroughSeq=lastSeq;r.receivedThroughSeq=receivedThroughSeq;
  if(nextSeq===lastSeq){r.state='completed';r.finishedAt=now;r.diagnostic=receivedThroughSeq<lastSeq?'records_missing':loss?'native_impact_unknown':null;}
  this.save(r);return r;
 }
 failedRead(requestId:string,conflict:boolean,now=Date.now()):void {
  const r=this.get(requestId);if(!r||!active(r))return;
  r.failures++;r.diagnostic=conflict?'observation_conflict':'source_unavailable';
  if(conflict||r.failures>=6||now>=r.deadline){r.state='failed';r.finishedAt=now;}
  else r.nextRetryAt=now+Math.min(120000,1000*5**(r.failures-1));
  this.save(r);
 }
}
