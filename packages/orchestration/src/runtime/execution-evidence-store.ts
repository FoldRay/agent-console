import type {DatabaseSync} from 'node:sqlite';
import {parseExecutionEvidenceSnapshot,parseExecutionEvidenceTransfer,sameHostScope} from '@agent-console/contracts';
import type {HostScope,ExecutionEvidenceSnapshot,ExecutionEvidenceAssessment,ExecutionEvidenceSummary,ExecutionEvidenceReceipt,ControlEvidenceRecord,ApprovalEvidenceRecord} from '@agent-console/contracts';
import {beginDomainTransaction} from './transaction.ts';
import {canonicalEvidence,verifyExecutionEvidence} from './execution-evidence-verifier.ts';
interface EvidenceState {scope:HostScope;source:ExecutionEvidenceSnapshot;controlThrough:number;approvalThrough:number;approvalPageSeen:boolean;pendingAck:boolean;nextPollAt:number;error:null|'source_unavailable'|'evidence_conflict';assessment:ExecutionEvidenceAssessment|null}
export class PlatformExecutionEvidence {
 private db:DatabaseSync;
 constructor(db:DatabaseSync){this.db=db;db.exec(`CREATE TABLE IF NOT EXISTS execution_evidence_stream(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,record TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS execution_control_evidence(attempt_id TEXT NOT NULL,seq INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(attempt_id,seq));
 CREATE TABLE IF NOT EXISTS execution_approval_evidence(attempt_id TEXT NOT NULL,seq INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(attempt_id,seq));`);}
 private attempt(taskId:string,attemptId:string):any {const row=this.db.prepare('SELECT record FROM demo_attempts WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);if(!row)throw Error('event_scope_mismatch');return JSON.parse(String(row.record));}
 get(taskId:string,attemptId:string):EvidenceState|null {const row=this.db.prepare('SELECT record FROM execution_evidence_stream WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);return row?JSON.parse(String(row.record)):null;}
 private save(taskId:string,r:EvidenceState){this.db.prepare('INSERT INTO execution_evidence_stream VALUES(?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET record=excluded.record').run(taskId,r.scope.attemptId,JSON.stringify(r));}
 observe(taskId:string,attemptId:string,value:unknown,now=Date.now()):void {
  const source=parseExecutionEvidenceSnapshot(value),scope=this.attempt(taskId,attemptId).command?.command?.scope;
  if(!scope||!sameHostScope(scope,source.scope))throw Error('event_scope_mismatch');
  const tx=beginDomainTransaction(this.db);try{
   const old=this.get(taskId,attemptId);if(old?.error==='evidence_conflict')throw Error('evidence_conflict');
   if(old&&(old.source.manifest&&(!source.manifest||canonicalEvidence(source.manifest)!==canonicalEvidence(old.source.manifest)||canonicalEvidence(source.seal)!==canonicalEvidence(old.source.seal))||source.controlThrough<old.controlThrough||source.approvalThrough<old.approvalThrough))throw Error('evidence_conflict');
   const r=old??{scope,source,controlThrough:0,approvalThrough:0,approvalPageSeen:false,pendingAck:false,nextPollAt:now,error:null,assessment:null};
   if(old&&(!old.source.manifest&&source.manifest||source.controlThrough>old.source.controlThrough||source.approvalThrough>old.source.approvalThrough||old.source.state!==source.state))r.nextPollAt=now;
   r.source=source;if(source.state==='conflict')r.error='evidence_conflict';this.save(taskId,r);tx.commit();
  }catch(error){tx.rollback();throw error;}
 }
 receive(taskId:string,attemptId:string,value:unknown,now=Date.now()):void {
  const transfer=parseExecutionEvidenceTransfer(value),tx=beginDomainTransaction(this.db);try{
   this.observe(taskId,attemptId,transfer.snapshot,now);const r=this.get(taskId,attemptId)!;if(r.error==='evidence_conflict')throw Error('evidence_conflict');
   const {page,kind}=transfer;if(page){const field=kind==='control'?'controlThrough':'approvalThrough',table=kind==='control'?'execution_control_evidence':'execution_approval_evidence';
    if(page.afterSeq>r[field])throw Error('evidence_conflict');
    for(const row of page.records){const old=this.db.prepare(`SELECT record FROM ${table} WHERE attempt_id=? AND seq=?`).get(attemptId,row.seq);if(old){if(canonicalEvidence(JSON.parse(String(old.record)))!==canonicalEvidence(row))throw Error('evidence_conflict');continue;}if(row.seq!==r[field]+1)throw Error('evidence_conflict');this.db.prepare(`INSERT INTO ${table} VALUES(?,?,?)`).run(attemptId,row.seq,JSON.stringify(row));r[field]=row.seq;}
    if(kind==='approval')r.approvalPageSeen=true;r.pendingAck=true;
   }
   this.save(taskId,r);tx.commit();
  }catch(error){tx.rollback();throw error;}
 }
 receipt(taskId:string,attemptId:string):ExecutionEvidenceReceipt|null {const r=this.get(taskId,attemptId);return r?.source.manifest?{protocolVersion:1,scope:r.scope,evidenceId:r.source.manifest.evidenceId,controlThroughSeq:r.controlThrough,approvalThroughSeq:r.approvalThrough}:null;}
 finish(taskId:string,attemptId:string,error:EvidenceState['error'],receipt:ExecutionEvidenceReceipt|null=null,now=Date.now()):void {
  const r=this.get(taskId,attemptId);if(!r||r.error==='evidence_conflict'&&error!=='evidence_conflict')return;r.error=error;
  r.pendingAck=!!error||!!r.source.manifest&&(!receipt||receipt.controlThroughSeq<r.controlThrough||receipt.approvalThroughSeq<r.approvalThrough);r.nextPollAt=now+(error||!r.source.manifest?30000:1000);this.save(taskId,r);
 }
 assess(taskId:string,attemptId:string,now=Date.now()):ExecutionEvidenceAssessment|null {
  const r=this.get(taskId,attemptId);if(!r?.source.manifest||!r.source.seal||r.source.state!=='complete'||!r.approvalPageSeen||r.controlThrough!==r.source.manifest.finalSeq||r.approvalThrough!==r.source.manifest.approvals.finalSeq)return null;
  const sourceRow=this.db.prepare('SELECT record FROM observation_sources WHERE task_id=? AND attempt_id=?').get(taskId,attemptId),source=sourceRow?JSON.parse(String(sourceRow.record)).source:null;
  const incidentRow=this.db.prepare('SELECT record FROM observation_incidents WHERE task_id=? AND attempt_id=?').get(taskId,attemptId),incident=incidentRow?JSON.parse(String(incidentRow.record)):null;
  const sealRow=this.db.prepare('SELECT record FROM observation_seals WHERE task_id=? AND attempt_id=?').get(taskId,attemptId),knownSeal=sealRow?JSON.parse(String(sealRow.record)).seal:null;
  const attempt=this.attempt(taskId,attemptId),events=this.db.prepare("SELECT record FROM demo_events WHERE task_id=? AND attempt_id=? AND record<>'null' ORDER BY seq").all(taskId,attemptId).map(x=>JSON.parse(String(x.record)));
  const expiredMessages=this.db.prepare("SELECT x.seq,x.event_type FROM event_body_expirations x JOIN demo_events e ON e.task_id=x.task_id AND e.attempt_id=x.attempt_id AND e.seq=x.seq WHERE x.task_id=? AND x.attempt_id=? AND e.record='null'").all(taskId,attemptId).map(row=>({seq:Number(row.seq),eventType:String(row.event_type)}));
  r.assessment=verifyExecutionEvidence({expiredMessages,manifest:r.source.manifest,seal:r.source.seal,controls:this.records<ControlEvidenceRecord>('execution_control_evidence',attemptId),approvals:this.records<ApprovalEvidenceRecord>('execution_approval_evidence',attemptId),events,decisions:attempt.decisions??{},...(attempt.command?.recovery?{resume:{priorAttemptId:attempt.command.recovery.priorAttemptId,nativeSessionId:attempt.command.recovery.nativeSessionId}}:{}),sourceFailure:!!(source?.loss||source?.stop)||incident?.state==='open'&&incident.reason==='observation_failure',conflict:!!knownSeal&&canonicalEvidence(knownSeal)!==canonicalEvidence(r.source.seal)||r.error==='evidence_conflict'||incident?.state==='open'&&['event_conflict','seal_conflict','event_scope_mismatch'].includes(incident.reason)},now);this.save(taskId,r);return r.assessment;
 }
 private records<T>(table:string,attemptId:string):T[]{return this.db.prepare(`SELECT record FROM ${table} WHERE attempt_id=? ORDER BY seq`).all(attemptId).map(x=>JSON.parse(String(x.record)) as T);}
 criticalEvents(taskId:string,attemptId:string):Array<Record<string,any>> {const r=this.get(taskId,attemptId);if(r?.assessment?.state!=='verified'||r.error==='evidence_conflict')return[];return this.records<ControlEvidenceRecord>('execution_control_evidence',attemptId).filter(r=>r.kind==='critical').map(r=>({...r.event,seq:r.seq}));}
 approvalStates(taskId:string,attemptId:string):Record<string,ApprovalEvidenceRecord['state']> {const r=this.get(taskId,attemptId);if(r?.assessment?.state!=='verified'||r.error==='evidence_conflict')return{};return Object.fromEntries(this.records<ApprovalEvidenceRecord>('execution_approval_evidence',attemptId).map(row=>[row.state.request.scope.interactionId,row.state]));}
 summary(taskId:string,attemptId:string):ExecutionEvidenceSummary|null {const r=this.get(taskId,attemptId);if(!r)return null;return {state:r.error==='evidence_conflict'?'conflict':r.source.state==='unsupported'?'unsupported':r.assessment?.state??'collecting',controlReceived:r.controlThrough,controlTotal:r.source.manifest?.finalSeq??null,approvalReceived:r.approvalThrough,approvalTotal:r.source.manifest?.approvals.finalSeq??null,pendingAck:r.pendingAck,error:r.error,assessment:r.assessment};}
 history(taskId:string,attemptId:string,kind:'control'|'approval',after=0,limit=16){this.attempt(taskId,attemptId);if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>64)throw Error('invalid_evidence_query');const table=kind==='control'?'execution_control_evidence':'execution_approval_evidence';const rows=this.db.prepare(`SELECT record FROM ${table} WHERE attempt_id=? AND seq>? ORDER BY seq LIMIT ?`).all(attemptId,after,limit+1).map(r=>JSON.parse(String(r.record))),items=rows.slice(0,limit);return {summary:this.summary(taskId,attemptId),kind,items,nextAfterSeq:rows.length>limit?items.at(-1).seq:null};}
 claim(now=Date.now()):Array<{runId:string;taskId:string;attemptId:string}>{const tx=beginDomainTransaction(this.db);try{
  const rows=this.db.prepare(`SELECT a.run_id,e.task_id,e.attempt_id,e.record FROM execution_evidence_stream e JOIN demo_attempts a USING(task_id,attempt_id)
   WHERE json_extract(e.record,'$.source.state')<>'unsupported' AND coalesce(json_extract(e.record,'$.error'),'')<>'evidence_conflict'
   AND (json_extract(e.record,'$.pendingAck')=1 OR json_extract(e.record,'$.assessment') IS NULL) AND json_extract(e.record,'$.nextPollAt')<=?
   ORDER BY json_extract(e.record,'$.nextPollAt'),e.rowid LIMIT 4`).all(now);
  for(const row of rows){const r=JSON.parse(String(row.record)) as EvidenceState;r.nextPollAt=now+30000;this.save(String(row.task_id),r);}tx.commit();return rows.map(r=>({runId:String(r.run_id),taskId:String(r.task_id),attemptId:String(r.attempt_id)}));
 }catch(error){tx.rollback();throw error;}}
}
