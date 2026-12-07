import {ExecutionHistoryStore} from './execution-history.ts';
import type {DatabaseSync} from 'node:sqlite';
import {parseHostScope,sameHostScope,parseHostSeal,parseExecutionEvidenceManifest,parseControlEvidencePage,parseApprovalEvidencePage,parseApprovalEvidenceSeal,parseExecutionEvidenceReceipt} from '@agent-console/contracts';
import type {HostScope,HostSeal,ExecutionEvidenceManifest,ControlEvidencePage,ApprovalEvidencePage} from '@agent-console/contracts';
export interface EvidenceCopy {scope:HostScope;manifest:ExecutionEvidenceManifest|null;seal:HostSeal|null;controlThrough:number;approvalThrough:number;approvalSealChecked:boolean;controlAck:number;approvalAck:number;state:'waiting'|'collecting'|'complete'|'unsupported'|'conflict';nextPollAt:number;error:null|'source_unavailable'|'evidence_conflict'}
/** Independent immutable materials; collecting them never modifies event ACKs or Task state. */
export class ExecutionEvidenceCopy {
 private db:DatabaseSync;private history:ExecutionHistoryStore;
 constructor(db:DatabaseSync,history?:ExecutionHistoryStore){this.db=db;this.history=history??new ExecutionHistoryStore(db);db.exec(`CREATE TABLE IF NOT EXISTS host_evidence_copy(host_id TEXT PRIMARY KEY,record TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS host_control_evidence_copy(host_id TEXT NOT NULL,seq INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(host_id,seq));
 CREATE TABLE IF NOT EXISTS host_approval_evidence_copy(host_id TEXT NOT NULL,seq INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(host_id,seq));`);}
 private scope(hostId:string):HostScope {const row=this.db.prepare('SELECT scope FROM hosts WHERE host_id=?').get(hostId);if(!row)throw Error('unknown_host');return parseHostScope(JSON.parse(String(row.scope)));}
 get(hostId:string):EvidenceCopy|null {const row=this.db.prepare('SELECT record FROM host_evidence_copy WHERE host_id=?').get(hostId);return row?JSON.parse(String(row.record)):null;}
 private initial(hostId:string):EvidenceCopy{return{scope:this.scope(hostId),manifest:null,seal:null,controlThrough:0,approvalThrough:0,approvalSealChecked:false,controlAck:0,approvalAck:0,state:'waiting',nextPollAt:0,error:null};}
 private save(hostId:string,r:EvidenceCopy){this.db.prepare('INSERT INTO host_evidence_copy VALUES(?,?) ON CONFLICT(host_id) DO UPDATE SET record=excluded.record').run(hostId,JSON.stringify(r));}
 private tx<T>(fn:()=>T):T{const own=!this.db.isTransaction;if(own)this.db.exec('BEGIN IMMEDIATE');try{const r=fn();if(own)this.db.exec('COMMIT');return r;}catch(error){if(own)this.db.exec('ROLLBACK');throw error;}}
 observe(hostId:string,manifestValue:unknown,sealValue:unknown):void {this.tx(()=>{
  const manifest=parseExecutionEvidenceManifest(manifestValue),seal=parseHostSeal(sealValue),r=this.get(hostId)??this.initial(hostId);
  if(!sameHostScope(r.scope,manifest.scope)||!sameHostScope(r.scope,seal.scope))throw Error('scope_mismatch');
  if(manifest.sealId!==seal.sealId||manifest.finalSeq!==seal.finalSeq||r.state==='conflict'||r.state==='unsupported'||r.manifest&&JSON.stringify(r.manifest)!==JSON.stringify(manifest)||r.seal&&JSON.stringify(r.seal)!==JSON.stringify(seal))throw Error('evidence_conflict');
  r.manifest=manifest;r.seal=seal;if(r.state!=='complete')r.state='collecting';r.error=null;this.save(hostId,r);
 });}
 receive(hostId:string,kind:'control'|'approval',value:unknown,approvalSealValue?:unknown):void {this.tx(()=>{
  const page=kind==='control'?parseControlEvidencePage(value):parseApprovalEvidencePage(value),r=this.get(hostId);if(!r?.manifest||r.state==='conflict')throw Error('evidence_conflict');if(!sameHostScope(r.scope,page.scope))throw Error('scope_mismatch');
  const table=kind==='control'?'host_control_evidence_copy':'host_approval_evidence_copy',field=kind==='control'?'controlThrough':'approvalThrough',last=kind==='control'?r.manifest.finalSeq:r.manifest.approvals.finalSeq;
  if(page.lastSeq!==last||page.afterSeq>r[field])throw Error('evidence_conflict');
  if(kind==='approval'){if(JSON.stringify(parseApprovalEvidenceSeal(approvalSealValue))!==JSON.stringify(r.manifest.approvals))throw Error('evidence_conflict');r.approvalSealChecked=true;}
  for(const record of page.records){const text=JSON.stringify(record),old=this.db.prepare(`SELECT record FROM ${table} WHERE host_id=? AND seq=?`).get(hostId,record.seq);if(old){if(old.record==='null'?!this.history.matches(hostId,kind,record.seq,record):String(old.record)!==text)throw Error('evidence_conflict');continue;}if(record.seq!==r[field]+1)throw Error('evidence_conflict');this.db.prepare(`INSERT INTO ${table} VALUES(?,?,?)`).run(hostId,record.seq,text);r[field]=record.seq;}
  r.state=r.approvalSealChecked&&r.controlThrough===r.manifest.finalSeq&&r.approvalThrough===r.manifest.approvals.finalSeq?'complete':'collecting';r.error=null;this.save(hostId,r);
 });}
 page(hostId:string,kind:'control'|'approval',afterSeq:number,limit=64):ControlEvidencePage|ApprovalEvidencePage {
  this.history.assertReadable(hostId);const r=this.get(hostId);if(!r?.manifest)throw Error('evidence_unavailable');const lastSeq=kind==='control'?r.controlThrough:r.approvalThrough,table=kind==='control'?'host_control_evidence_copy':'host_approval_evidence_copy';
  if(!Number.isSafeInteger(afterSeq)||afterSeq<0||afterSeq>lastSeq||!Number.isSafeInteger(limit)||limit<1||limit>64)throw Error('invalid_cursor');
  const records:unknown[]=[];let bytes=0;for(const row of this.db.prepare(`SELECT record FROM ${table} WHERE host_id=? AND seq>? ORDER BY seq LIMIT ?`).all(hostId,afterSeq,limit)){const text=String(row.record),size=Buffer.byteLength(text);if(size>1024*1024)throw Error('evidence_limit');if(records.length&&bytes+size>1024*1024)break;records.push(JSON.parse(text));bytes+=size;}
  const page={protocolVersion:1,scope:r.scope,afterSeq,nextSeq:afterSeq+records.length,lastSeq,records};return kind==='control'?parseControlEvidencePage(page):parseApprovalEvidencePage(page);
 }
 /** Physical stop only; does not certify approval outcomes or restore missing events. */
 stopped(hostId:string):boolean {
  if(this.history.get(hostId))return true;
  const r=this.get(hostId);if(r?.state!=='complete'||r.seal?.protocolVersion!==1||!r.manifest)return false;
  const record=(seq:number)=>{const row=this.db.prepare('SELECT record FROM host_control_evidence_copy WHERE host_id=? AND seq=?').get(hostId,seq);return row?JSON.parse(String(row.record)):null;};
  const start=record(1),exit=record(r.seal.exitSeq);
  return start?.kind==='critical'&&start.event?.type==='host.started'&&sameHostScope(start.event,r.scope)&&start.event.controlEvidenceProtocol===1&&exit?.kind==='critical'&&exit.event?.type==='native.exited';
 }
 snapshot(hostId:string){const r=this.get(hostId)??this.initial(hostId);const {scope,manifest,seal,controlThrough,approvalThrough,state,error}=r;return{protocolVersion:1 as const,scope,manifest,seal,controlThrough,approvalThrough,state,error};}
 acknowledge(hostId:string,value:unknown){const receipt=parseExecutionEvidenceReceipt(value);return this.tx(()=>{
  const r=this.get(hostId);if(!r?.manifest||r.state==='conflict'||receipt.evidenceId!==r.manifest.evidenceId)throw Error('evidence_conflict');if(!sameHostScope(receipt.scope,r.scope))throw Error('scope_mismatch');
  for(const [table,through,available] of [['host_control_evidence_copy',receipt.controlThroughSeq,r.controlThrough],['host_approval_evidence_copy',receipt.approvalThroughSeq,r.approvalThrough]] as const){if(through>available||Number(this.db.prepare(`SELECT count(*) n FROM ${table} WHERE host_id=? AND seq<=?`).get(hostId,through)!.n)!==through)throw Error('evidence_conflict');}
  r.controlAck=Math.max(r.controlAck,receipt.controlThroughSeq);r.approvalAck=Math.max(r.approvalAck,receipt.approvalThroughSeq);this.save(hostId,r);return receipt;
 });}
 claim(now=Date.now()):string[]{return this.tx(()=>{
  const rows=this.db.prepare(`SELECT h.host_id FROM hosts h LEFT JOIN host_evidence_copy c ON h.host_id=c.host_id
   WHERE NOT EXISTS(SELECT 1 FROM host_history_releases x WHERE x.host_id=h.host_id) AND (c.host_id IS NULL OR (json_extract(c.record,'$.state') IN ('waiting','collecting') AND json_extract(c.record,'$.nextPollAt')<=?))
   ORDER BY coalesce(json_extract(c.record,'$.nextPollAt'),0),h.rowid LIMIT 4`).all(now);
  for(const row of rows){const id=String(row.host_id),r=this.get(id)??this.initial(id);r.nextPollAt=now+30000;this.save(id,r);}return rows.map(r=>String(r.host_id));
 });}
 finish(hostId:string,result:'progress'|'waiting'|'unsupported'|'unavailable'|'conflict',now=Date.now()):void {this.tx(()=>{const r=this.get(hostId)??this.initial(hostId);if(r.state==='complete'||r.state==='conflict')return;if(result==='unsupported'){if(r.manifest)throw Error('evidence_conflict');r.state='unsupported';}if(result==='conflict')r.state='conflict';r.error=result==='conflict'?'evidence_conflict':result==='unavailable'?'source_unavailable':null;r.nextPollAt=now+(result==='progress'?1000:30000);this.save(hostId,r);});}
}
