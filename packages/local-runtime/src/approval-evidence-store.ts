import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {parseHostScope,sameHostScope,parseApprovalEvidenceRecord,parseApprovalEvidenceSeal,parseEvidenceApprovalState} from '@agent-console/contracts';
import type {HostScope,ApprovalEvidenceRecord,ApprovalEvidenceSeal,ApprovalEvidencePage,EvidenceApprovalState,EvidenceOutbox} from '@agent-console/contracts';
/** New stores opt in at creation. Opening an old store never invents a complete history. */
export class ApprovalEvidenceStore {
 private db:DatabaseSync;readonly scope:HostScope|null;
 constructor(db:DatabaseSync,createScope?:HostScope){
  this.db=db;
  if(createScope){const scope=parseHostScope(createScope);db.exec('CREATE TABLE approval_evidence_boundary(singleton INTEGER PRIMARY KEY CHECK(singleton=1),scope TEXT NOT NULL,last_seq INTEGER NOT NULL);CREATE TABLE approval_evidence(seq INTEGER PRIMARY KEY,record TEXT NOT NULL);CREATE TABLE approval_evidence_seal(singleton INTEGER PRIMARY KEY CHECK(singleton=1),record TEXT NOT NULL)');db.prepare('INSERT INTO approval_evidence_boundary VALUES(1,?,0)').run(JSON.stringify(scope));}
  const supported=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='approval_evidence_boundary'").get();
  if(!supported){this.scope=null;return;}
  const row=db.prepare('SELECT scope FROM approval_evidence_boundary WHERE singleton=1').get();if(!row)throw Error('approval_evidence_gap');this.scope=parseHostScope(JSON.parse(String(row.scope)));
 }
 assertOpen():void {if(this.scope&&this.readSeal())throw Error('approval_evidence_sealed');}
 lastSeq():number {if(!this.scope)throw Error('evidence_unsupported');const row=this.db.prepare('SELECT last_seq FROM approval_evidence_boundary WHERE singleton=1').get();if(!row||!Number.isSafeInteger(row.last_seq)||Number(row.last_seq)<0||Number(row.last_seq)>50000)throw Error('approval_evidence_gap');return Number(row.last_seq);}
 append(event:string,occurredAt:number,state:EvidenceApprovalState,outbox:EvidenceOutbox[]):void {
  if(!this.scope)return;this.assertOpen();if(!this.db.isTransaction)throw Error('evidence_transaction_required');if(!sameHostScope(state.request.scope,this.scope))throw Error('scope_mismatch');
  const record=parseApprovalEvidenceRecord({seq:this.lastSeq()+1,event,occurredAt,state,outbox});
  this.db.prepare('INSERT INTO approval_evidence VALUES(?,?)').run(record.seq,JSON.stringify(record));this.db.prepare('UPDATE approval_evidence_boundary SET last_seq=? WHERE singleton=1').run(record.seq);
 }
 readSeal():ApprovalEvidenceSeal|null {
  if(!this.scope)return null;const row=this.db.prepare('SELECT record FROM approval_evidence_seal WHERE singleton=1').get();if(!row)return null;
  const seal=parseApprovalEvidenceSeal(JSON.parse(String(row.record)));if(!sameHostScope(seal.scope,this.scope))throw Error('scope_mismatch');return seal;
 }
 page(afterSeq:number,limit=64):ApprovalEvidencePage {
  if(!this.scope)throw Error('evidence_unsupported');const lastSeq=this.lastSeq();
  if(!Number.isSafeInteger(afterSeq)||afterSeq<0||afterSeq>lastSeq||!Number.isSafeInteger(limit)||limit<1||limit>64)throw Error('invalid_cursor');
  const records:ApprovalEvidenceRecord[]=[];let bytes=0;
  for(const row of this.db.prepare('SELECT record FROM approval_evidence WHERE seq>? ORDER BY seq LIMIT ?').all(afterSeq,limit)){
   const text=String(row.record),size=Buffer.byteLength(text);if(size>1024*1024)throw Error('evidence_limit');if(records.length&&bytes+size>1024*1024)break;
   const record=parseApprovalEvidenceRecord(JSON.parse(text));if(record.seq!==afterSeq+records.length+1||!sameHostScope(record.state.request.scope,this.scope))throw Error('approval_evidence_gap');records.push(record);bytes+=size;
  }
  if(!records.length&&afterSeq<lastSeq)throw Error('approval_evidence_gap');return{protocolVersion:1,scope:this.scope,afterSeq,nextSeq:afterSeq+records.length,lastSeq,records};
 }
 seal(now=Date.now()):ApprovalEvidenceSeal {
  if(!this.scope)throw Error('evidence_unsupported');this.db.exec('BEGIN IMMEDIATE');try{
   const prior=this.readSeal();if(prior){this.db.exec('COMMIT');return prior;}
   const finalSeq=this.lastSeq(),latest=new Map<string,ApprovalEvidenceRecord>();let after=0;
   do{const page=this.page(after);for(const r of page.records)latest.set(r.state.request.scope.interactionId,r);after=page.nextSeq;}while(after<finalSeq);
   const states=this.db.prepare('SELECT approval_key,snapshot FROM approvals').all();if(states.length!==latest.size)throw Error('approval_evidence_gap');
   for(const row of states){const state=parseEvidenceApprovalState(JSON.parse(String(row.snapshot))),record=latest.get(state.request.scope.interactionId);
    const outbox=this.db.prepare('SELECT effect_id,kind,status FROM approval_outbox WHERE approval_key=? ORDER BY rowid').all(String(row.approval_key)).map(r=>({effectId:String(r.effect_id),kind:r.kind,status:r.status}));
    if(!sameHostScope(state.request.scope,this.scope)||!record||JSON.stringify(record.state)!==JSON.stringify(state)||JSON.stringify(record.outbox)!==JSON.stringify(outbox))throw Error('approval_evidence_gap');
   }
   const seal=parseApprovalEvidenceSeal({protocolVersion:1,scope:this.scope,sealId:randomUUID(),finalSeq,interactionCount:latest.size,sealedAt:new Date(now).toISOString()});
   this.db.prepare('INSERT INTO approval_evidence_seal VALUES(1,?)').run(JSON.stringify(seal));this.db.exec('COMMIT');return seal;
  }catch(error){this.db.exec('ROLLBACK');throw error;}
 }
}
/** Read-only after Host exit; neither missing files nor old stores are upgraded. */
export function readApprovalEvidence(path:string,scope:HostScope,afterSeq=0,limit=64):{seal:ApprovalEvidenceSeal|null;page:ApprovalEvidencePage}{
 const db=new DatabaseSync(path,{readOnly:true,timeout:5000});try{const evidence=new ApprovalEvidenceStore(db);if(!evidence.scope||!sameHostScope(evidence.scope,scope))throw Error(evidence.scope?'scope_mismatch':'evidence_unsupported');return{seal:evidence.readSeal(),page:evidence.page(afterSeq,limit)};}finally{db.close();}
}
