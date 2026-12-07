import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {isPlainAgentMessage,parseControlEvidenceRecord,parseExecutionEvidenceManifest,parseApprovalEvidenceSeal,sameHostScope} from '@agent-console/contracts';
import type {HostScope,HostSeal,ControlEvidencePage,ControlEvidenceRecord,ExecutionEvidenceManifest,ApprovalEvidenceSeal} from '@agent-console/contracts';
/** Classification and critical content are committed with the original event allocation. */
export class ControlEvidenceStore {
 private db:DatabaseSync;private scope:HostScope;readonly supported:boolean;
 constructor(db:DatabaseSync,scope:HostScope,create=false){
  this.db=db;this.scope=scope;
  if(create)db.exec('CREATE TABLE control_evidence(seq INTEGER PRIMARY KEY,record TEXT NOT NULL);CREATE TABLE execution_evidence_seal(singleton INTEGER PRIMARY KEY CHECK(singleton=1),record TEXT NOT NULL)');
  this.supported=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control_evidence'").get();
 }
 append(seq:number,event:Record<string,unknown>):void {
  if(!this.supported)return;if(!this.db.isTransaction)throw Error('evidence_transaction_required');
  const plain=isPlainAgentMessage(event),record=parseControlEvidenceRecord({seq,eventType:event.type,kind:plain?'message':'critical',event:plain?null:event});
  const text=JSON.stringify(record);if(Buffer.byteLength(text)>1024*1024)throw Error('evidence_limit');
  this.db.prepare('INSERT INTO control_evidence VALUES(?,?)').run(seq,text);
 }
 page(afterSeq:number,lastSeq:number,limit=64):ControlEvidencePage {
  if(!this.supported)throw Error('evidence_unsupported');
  if(!Number.isSafeInteger(afterSeq)||afterSeq<0||afterSeq>lastSeq||!Number.isSafeInteger(limit)||limit<1||limit>64)throw Error('invalid_cursor');
  const records:ControlEvidenceRecord[]=[];let bytes=0;
  for(const row of this.db.prepare('SELECT record FROM control_evidence WHERE seq>? ORDER BY seq LIMIT ?').all(afterSeq,limit)){
   const text=String(row.record),size=Buffer.byteLength(text);if(size>1024*1024)throw Error('evidence_limit');if(records.length&&bytes+size>1024*1024)break;
   const record=parseControlEvidenceRecord(JSON.parse(text));if(record.seq!==afterSeq+records.length+1||record.seq>lastSeq)throw Error('control_evidence_gap');records.push(record);bytes+=size;
  }
  if(!records.length&&afterSeq<lastSeq)throw Error('control_evidence_gap');return{protocolVersion:1,scope:this.scope,afterSeq,nextSeq:afterSeq+records.length,lastSeq,records};
 }
 manifest():ExecutionEvidenceManifest|null {
  if(!this.supported)return null;const row=this.db.prepare('SELECT record FROM execution_evidence_seal WHERE singleton=1').get();if(!row)return null;
  const manifest=parseExecutionEvidenceManifest(JSON.parse(String(row.record)));if(!sameHostScope(manifest.scope,this.scope))throw Error('scope_mismatch');return manifest;
 }
 seal(hostSeal:HostSeal,approvalValue:ApprovalEvidenceSeal,now=Date.now()):ExecutionEvidenceManifest {
  if(!this.supported)throw Error('evidence_unsupported');const approvals=parseApprovalEvidenceSeal(approvalValue);
  if(!sameHostScope(approvals.scope,this.scope)||!sameHostScope(hostSeal.scope,this.scope))throw Error('scope_mismatch');
  this.db.exec('BEGIN IMMEDIATE');try{
   const prior=this.manifest();if(prior){if(prior.sealId!==hostSeal.sealId||JSON.stringify(prior.approvals)!==JSON.stringify(approvals))throw Error('evidence_conflict');this.db.exec('COMMIT');return prior;}
   let after=0;do{const page=this.page(after,hostSeal.finalSeq);for(const record of page.records){
    const original=this.db.prepare('SELECT payload FROM events WHERE seq=?').get(record.seq);if(!original)continue;let event;try{event=JSON.parse(String(original.payload));}catch{continue;}
    if(record.kind==='message'?!isPlainAgentMessage(event):JSON.stringify(record.event)!==JSON.stringify(event))throw Error('evidence_conflict');
   }after=page.nextSeq;}while(after<hostSeal.finalSeq);
   const manifest=parseExecutionEvidenceManifest({protocolVersion:1,scope:this.scope,evidenceId:randomUUID(),sealId:hostSeal.sealId,finalSeq:hostSeal.finalSeq,approvals,sealedAt:new Date(Math.max(now,Date.parse(approvals.sealedAt),Date.parse(hostSeal.sealedAt))).toISOString()});
   this.db.prepare('INSERT INTO execution_evidence_seal VALUES(1,?)').run(JSON.stringify(manifest));this.db.exec('COMMIT');return manifest;
  }catch(error){this.db.exec('ROLLBACK');throw error;}
 }
}
