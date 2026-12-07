import {ControlEvidenceStore} from './control-evidence-store.ts';
import type {ApprovalEvidenceSeal} from '@agent-console/contracts';
import {parseObservationLoss} from '@agent-console/contracts';
import type {ObservationLoss} from '@agent-console/contracts';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { HostControlError, parseHostScope, sameHostScope, parseHostSeal, parseObservationStopReceipt } from '@agent-console/contracts';
import type {ObservationStopReceipt} from '@agent-console/contracts';
import type { HostScope, HostSeal, ObservationWindow } from '@agent-console/contracts';
export type { HostSeal } from '@agent-console/contracts';
export interface HostEvent { seq: number; [key: string]: unknown }
export class HostJournal {
  #db: DatabaseSync; #evidence!:ControlEvidenceStore; #durableBoundary=false; #sealable=false; readonly scope: HostScope;
  constructor(path: string, scope: HostScope, readOnly = false) {
    this.scope = parseHostScope(scope);
    if (!readOnly && existsSync(path)) throw new HostControlError('journal_exists');
    this.#db = new DatabaseSync(path, { readOnly, timeout: 5000 });
    try {
      if (!readOnly) {
        // Readers may arrive before the control endpoint exists. Publish the schema
        // and identity together so they cannot observe an empty binding as foreign.
        this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE events(seq INTEGER PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL); CREATE TABLE binding(value TEXT NOT NULL); CREATE TABLE control(generation INTEGER NOT NULL); INSERT INTO control VALUES(0); CREATE TABLE event_frontier(singleton INTEGER PRIMARY KEY CHECK(singleton=1),allocated_seq INTEGER NOT NULL CHECK(allocated_seq>=0)); INSERT INTO event_frontier VALUES(1,0); CREATE TABLE stream_seal(singleton INTEGER PRIMARY KEY CHECK(singleton=1),record TEXT NOT NULL); PRAGMA user_version=2;');
        this.#db.prepare('INSERT INTO binding VALUES(?)').run(JSON.stringify(this.scope));
        this.#db.exec('CREATE TABLE observation_stop(singleton INTEGER PRIMARY KEY CHECK(singleton=1),record TEXT NOT NULL)');
        this.#db.exec('CREATE TABLE observation_loss(singleton INTEGER PRIMARY KEY CHECK(singleton=1),record TEXT NOT NULL)');
        this.#evidence=new ControlEvidenceStore(this.#db,this.scope,true);
        this.#db.exec('COMMIT');
      }
      if(readOnly)this.#evidence=new ControlEvidenceStore(this.#db,this.scope);
      const version=Number(this.#db.prepare('PRAGMA user_version').get()!.user_version);
      if(version!==0&&version!==1&&version!==2)throw new HostControlError('journal_upgrade_required');
      this.#durableBoundary=version>=1;
      this.#sealable=version===2;
      if(this.#durableBoundary&&!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_frontier'").get())throw new HostControlError('observation_gap');
      if(this.#sealable&&!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stream_seal'").get())throw new HostControlError('observation_gap');
      const row = this.#db.prepare('SELECT value FROM binding').get();
      if (!row || !sameHostScope(parseHostScope(JSON.parse(String(row.value))), this.scope)) throw new HostControlError('scope_mismatch');
    } catch (error) { this.#db.close(); throw error; }
  }
  close(): void { this.#db.close(); }
  observationLoss():ObservationLoss|null {
    if(!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation_loss'").get())return null;
    const row=this.#db.prepare('SELECT record FROM observation_loss WHERE singleton=1').get();if(!row)return null;
    const loss=parseObservationLoss(JSON.parse(String(row.record)));if(!sameHostScope(loss.scope,this.scope))throw new HostControlError('scope_mismatch');return loss;
  }
  recordObservationLoss():ObservationLoss {
    const prior=this.observationLoss();if(prior)return prior;
    const loss=parseObservationLoss({protocolVersion:1,scope:this.scope,lossId:randomUUID(),revision:1,detectedAt:new Date().toISOString(),stage:'native_stream',reason:'protocol_or_transport_failure',seqRange:null,impact:'unknown'});
    this.#db.prepare('INSERT INTO observation_loss VALUES(1,?)').run(JSON.stringify(loss));return loss;
  }
  observationStopSupported():boolean {
    return !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation_stop'").get();
  }
  observationStop():ObservationStopReceipt|null {
    if(!this.observationStopSupported())return null;
    const row=this.#db.prepare('SELECT record FROM observation_stop WHERE singleton=1').get();
    if(!row)return null;
    const receipt=parseObservationStopReceipt(JSON.parse(String(row.record)));
    if(!sameHostScope(receipt.scope,this.scope))throw new HostControlError('scope_mismatch');
    return receipt;
  }
  requestObservationStop(stopId:string):{fresh:boolean;receipt:ObservationStopReceipt} {
    const existing=this.observationStop();
    if(existing){if(existing.stopId!==stopId)throw new HostControlError('observation_stop_conflict');return {fresh:false,receipt:existing};}
    if(!this.observationStopSupported())throw new HostControlError('unsupported_operation');
    const receipt=parseObservationStopReceipt({protocolVersion:1,scope:this.scope,stopId,reason:'observation_failure',acceptedAt:new Date().toISOString(),stoppedAt:null});
    // This control fact remains readable when the mapped event stream is damaged.
    this.#db.prepare('INSERT INTO observation_stop VALUES(1,?)').run(JSON.stringify(receipt));
    return {fresh:true,receipt};
  }
  confirmObservationStop():void {
    const receipt=this.observationStop();
    if(receipt&&!receipt.stoppedAt)this.#db.prepare('UPDATE observation_stop SET record=? WHERE singleton=1').run(JSON.stringify({...receipt,stoppedAt:new Date(Math.max(Date.now(),Date.parse(receipt.acceptedAt))).toISOString()}));
  }
  append(event: Record<string, unknown>): HostEvent {
    if(this.#sealable&&this.#db.prepare('SELECT 1 FROM stream_seal').get())throw new HostControlError('journal_sealed');
    // Sequence belongs to the journal allocation, including callers replaying a shaped event.
    event={...event};delete event.seq;
    const payload = JSON.stringify(event);
    const reserve = event.type === 'host.failed' || event.type === 'host.cancelled' || event.type === 'host.completed' || event.type === 'task.observation_loss' || event.type === 'native.exited' || event.type === 'host.stop_unknown';
    if (Buffer.byteLength(payload) > 1024 * 1024 || this.lastSeq() >= (reserve ? 10010 : 10000)) throw new HostControlError('host_event_limit');
    // New journals allocate independently of the rows that happen to remain readable.
    // acquire() already owns a transaction; never commit its generation separately.
    const ownsTransaction=!this.#db.isTransaction;
    if(ownsTransaction)this.#db.exec('BEGIN IMMEDIATE');
    try{
      const next=this.lastSeq()+1;
      this.#db.prepare('INSERT INTO events(seq,type,payload) VALUES(?,?,?)').run(next,String(event.type),payload);
      this.#evidence.append(next,event);
      this.#db.prepare('UPDATE event_frontier SET allocated_seq=? WHERE singleton=1').run(next);
      if(ownsTransaction)this.#db.exec('COMMIT');
      return {...event,seq:next};
    }catch(error){if(ownsTransaction)this.#db.exec('ROLLBACK');throw error;}
  }

  requestCancellation(cancellationId: string): boolean {
    if (this.#db.prepare("SELECT 1 FROM events WHERE type='execution.cancel_requested' LIMIT 1").get()) return false;
    this.append({ type: 'execution.cancel_requested', cancellationId }); return true;
  }
  sequenceBoundary(): 'allocated'|'legacy_max' {return this.#durableBoundary?'allocated':'legacy_max';}
  seal(exitSeq:number):HostSeal {
    if(!this.#sealable)throw new HostControlError('journal_upgrade_required');
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const prior=this.readSeal();
      if(prior){if(prior.exitSeq!==exitSeq)throw new HostControlError('seal_conflict');this.#db.exec('COMMIT');return prior;}
      const finalSeq=this.lastSeq();
      if(!Number.isSafeInteger(exitSeq)||exitSeq<1||exitSeq>finalSeq)throw new HostControlError('invalid_seal');
      const exit=this.#db.prepare('SELECT type FROM events WHERE seq=?').get(exitSeq);
      const count=Number(this.#db.prepare('SELECT count(*) n FROM events WHERE seq BETWEEN 1 AND ?').get(finalSeq)!.n);
      if(exit?.type!=='native.exited'||count!==finalSeq)throw new HostControlError('observation_gap');
      const seal:HostSeal={protocolVersion:1,sealId:randomUUID(),scope:this.scope,finalSeq,exitSeq,sealedAt:new Date().toISOString(),coverage:'mapped_events_only'};
      this.#db.prepare('INSERT INTO stream_seal VALUES(1,?)').run(JSON.stringify(seal));
      this.#db.exec('COMMIT');return seal;
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
  }
  sealFailure(exitSeq:number,stoppedAt:string):HostSeal {
    if(!this.#sealable)throw new HostControlError('journal_upgrade_required');
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const prior=this.readSeal();if(prior){if(prior.protocolVersion!==2||prior.exitSeq!==exitSeq||prior.stoppedAt!==stoppedAt)throw new HostControlError('seal_conflict');this.#db.exec('COMMIT');return prior;}
      if(this.#db.prepare('SELECT type FROM events WHERE seq=?').get(exitSeq)?.type!=='host.failed')throw new HostControlError('invalid_seal');
      const seal=parseHostSeal({protocolVersion:2,sealId:randomUUID(),scope:this.scope,finalSeq:this.lastSeq(),exitSeq,sealedAt:new Date().toISOString(),coverage:'mapped_events_only',outcome:'failed',stoppedAt,loss:this.observationLoss()});
      this.#db.prepare('INSERT INTO stream_seal VALUES(1,?)').run(JSON.stringify(seal));this.#db.exec('COMMIT');return seal;
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
  }
  readSeal():HostSeal|null {
    if(!this.#sealable)return null;
    const row=this.#db.prepare('SELECT record FROM stream_seal WHERE singleton=1').get();if(!row)return null;
    let seal:HostSeal;try{seal=parseHostSeal(JSON.parse(String(row.record)));}catch{throw new HostControlError('observation_gap');}
    if(!sameHostScope(seal.scope,this.scope)||seal.finalSeq!==this.lastSeq())throw new HostControlError('seal_conflict');
    const exit=this.#db.prepare('SELECT type FROM events WHERE seq=?').get(seal.exitSeq);
    if(seal.protocolVersion===1){if(exit?.type!=='native.exited')throw new HostControlError('observation_gap');}
    else {
      if(exit&&exit.type!=='host.failed'||JSON.stringify(seal.loss)!==JSON.stringify(this.observationLoss()))throw new HostControlError('seal_conflict');
    }
    return seal;
  }
  evidenceSupported(){return this.#evidence.supported;}
  evidenceManifest(){return this.#evidence.manifest();}
  evidencePage(afterSeq=0,limit=64){return this.#evidence.page(afterSeq,this.lastSeq(),limit);}
  sealEvidence(approvals:ApprovalEvidenceSeal,now=Date.now()){const seal=this.readSeal();if(!seal)throw new HostControlError('evidence_not_sealed');return this.#evidence.seal(seal,approvals,now);}
  lastSeq(): number {
    if(!this.#durableBoundary)return Number(this.#db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()!.seq);
    const row=this.#db.prepare('SELECT allocated_seq FROM event_frontier WHERE singleton=1').get();
    if(!row||!Number.isSafeInteger(row.allocated_seq)||Number(row.allocated_seq)<0)throw new HostControlError('observation_gap');
    return Number(row.allocated_seq);
  }
  generation(): number { return Number(this.#db.prepare('SELECT generation FROM control').get()!.generation); }
  acquire(expected: number): HostEvent {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.generation() !== expected || !Number.isSafeInteger(expected + 1)) throw new HostControlError('generation_conflict');
      this.#db.prepare('UPDATE control SET generation=?').run(expected + 1);
      const event = this.append({ type: 'controller.acquired', generation: expected + 1 });
      this.#db.exec('COMMIT'); return event;
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  events(afterSeq: number, limit: number): { events: HostEvent[]; nextSeq: number; lastSeq: number } {
    const lastSeq = this.lastSeq();
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > lastSeq || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new HostControlError('invalid_cursor');
    const rows = this.#db.prepare('SELECT seq,payload FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(afterSeq, limit);
    const events: HostEvent[] = []; let bytes = 0; let nextSeq = afterSeq;
    for (const row of rows) {
      if (Number(row.seq) !== nextSeq + 1) throw new HostControlError('observation_gap');
      const payload = String(row.payload); const size = Buffer.byteLength(payload);
      if (events.length && bytes + size > 1024 * 1024) break;
      bytes += size; nextSeq = Number(row.seq); events.push({ ...JSON.parse(payload), seq: nextSeq });
    }
    if (afterSeq < lastSeq && events.length === 0) throw new HostControlError('observation_gap');
    return { events, nextSeq, lastSeq };
  }
  /** Scanning beyond a missing record is explicit; nextSeq is never a contiguous ACK. */
  eventWindow(afterSeq:number,limit:number):ObservationWindow {
    if(!this.#durableBoundary)throw new HostControlError('observation_window_unsupported');
    const lastSeq=this.lastSeq();
    if(!Number.isSafeInteger(afterSeq)||afterSeq<0||afterSeq>lastSeq||!Number.isSafeInteger(limit)||limit<1||limit>64)throw new HostControlError('invalid_cursor');
    const rows=this.#db.prepare('SELECT seq,payload FROM events WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?').all(afterSeq,lastSeq,limit+1);
    const events:HostEvent[]=[];let bytes=0,nextSeq=afterSeq,truncated=false,scanned=0;
    for(const row of rows){
      const payload=String(row.payload),size=Buffer.byteLength(payload);
      if(scanned===limit||(events.length>0&&bytes+size>1024*1024)){truncated=true;break;}
      scanned++;nextSeq=Number(row.seq);
      // An unreadable allocated row remains a hole, not a fabricated event. Keep
      // scanning bounded pages so its later records and stop facts can be collected.
      if(size>1024*1024)continue;
      let event;try{event=JSON.parse(payload);}catch{continue;}
      if(!event||typeof event!=='object'||Array.isArray(event)||typeof event.type!=='string'||!event.type)continue;
      events.push({...event,seq:nextSeq});bytes+=size;
    }
    if(!truncated)nextSeq=lastSeq;
    return {protocolVersion:1,scope:this.scope,afterSeq,nextSeq,lastSeq,events};
  }
  snapshot(connected: boolean) {
    const terminal = this.#db.prepare("SELECT payload FROM events WHERE type IN ('native.exited','host.failed') ORDER BY seq DESC LIMIT 1").get();
    const session = this.#db.prepare("SELECT payload FROM events WHERE type='session.bound' ORDER BY seq DESC LIMIT 1").get();
    const seal=this.readSeal(),exit=terminal?JSON.parse(String(terminal.payload)):null;
    const first=this.#db.prepare('SELECT payload FROM events WHERE seq=1').get();
    const failureSealRequired=first&&JSON.parse(String(first.payload)).failureSealProtocol===1;
    const terminalConfirmed=seal?.protocolVersion===2||terminal&&(!this.#sealable||exit.type==='host.failed'&&!failureSealRequired||seal!==null);
    return { controlEvidenceProtocol:this.#evidence.supported?1:null,evidenceManifest:this.evidenceManifest(),scope: this.scope, generation: this.generation(), lastSeq: this.lastSeq(), sequenceBoundary:this.sequenceBoundary(),eventWindowProtocol:this.#durableBoundary?1:null,observationStopProtocol:this.observationStopSupported()?1:null,observationStop:this.observationStop(),observationLoss:this.observationLoss(),sealSupported:this.#sealable,seal,
      observation: terminalConfirmed ? 'exit_recorded' : connected ? 'host_connected' : 'execution_unknown',
      exit: terminal ? JSON.parse(String(terminal.payload)) : null,
      nativeSessionId: session ? JSON.parse(String(session.payload)).nativeSessionId : null };
  }
}
