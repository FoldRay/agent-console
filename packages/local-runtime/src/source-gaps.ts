import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {parseHostScope,parseObservationSource,parseSourceGapReport,parseSourceGapReceipt,sameHostScope} from '@agent-console/contracts';
import type {HostScope,SourceGapReport,SourceGapPage,SourceGapReceipt,SourceRecheck,SequenceRange} from '@agent-console/contracts';
/** Separate durable sequence; appending or acknowledging a report never modifies mapped events. */
export class SourceGaps {
 private db:DatabaseSync;
 constructor(db:DatabaseSync){this.db=db;db.exec(`
  CREATE TABLE IF NOT EXISTS host_gap_stream(host_id TEXT PRIMARY KEY,last_seq INTEGER NOT NULL,acked_seq INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS host_gap_reports(host_id TEXT NOT NULL,seq INTEGER NOT NULL,gap_id TEXT NOT NULL,kind TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(host_id,seq));
 `);}
 private scope(hostId:string):HostScope {const row=this.db.prepare('SELECT scope FROM hosts WHERE host_id=?').get(hostId);if(!row)throw Error('unknown_host');return parseHostScope(JSON.parse(String(row.scope)));}
 last(hostId:string):number {return Number(this.db.prepare('SELECT last_seq FROM host_gap_stream WHERE host_id=?').get(hostId)?.last_seq??0);}
 reconcile(hostId:string,now=Date.now()):void {
  const own=!this.db.isTransaction;if(own)this.db.exec('BEGIN IMMEDIATE');
  try{
   const scope=this.scope(hostId),read=(table:string)=>{const row=this.db.prepare(`SELECT record FROM ${table} WHERE host_id=?`).get(hostId);return row?JSON.parse(String(row.record)):null;};
   const collection=read('host_source_collection')??{scannedThroughSeq:0,repair:null},loss=read('host_observation_losses'),stop=read('host_observation_stops');
   const source=parseObservationSource({protocolVersion:1,scope,...collection,stop,...(loss?{loss}:{})});
   const row=this.db.prepare('SELECT record FROM source_rechecks WHERE host_id=? ORDER BY rowid DESC LIMIT 1').get(hostId),recheck:SourceRecheck|null=row?JSON.parse(String(row.record)):null;
   const received=new Set(this.db.prepare('SELECT host_seq FROM received_events WHERE host_id=? AND host_seq<=?').all(hostId,source.scannedThroughSeq).map(r=>Number(r.host_seq)));
   const ranges:SequenceRange[]=[];for(let seq=1;seq<=source.scannedThroughSeq;seq++){if(received.has(seq))continue;const tail=ranges.at(-1);if(tail&&tail[1]+1===seq)tail[1]=seq;else ranges.push([seq,seq]);}
   for(const kind of ['sequence','native_stream'] as const){
    const oldRow=this.db.prepare('SELECT record FROM host_gap_reports WHERE host_id=? AND kind=? ORDER BY seq DESC LIMIT 1').get(hostId,kind),old:SourceGapReport|null=oldRow?parseSourceGapReport(JSON.parse(String(oldRow.record))):null;
    if(kind==='sequence'&&!ranges.length&&!old||kind==='native_stream'&&!loss&&!old)continue;
    let state:SourceGapReport['state']='open';
    if(kind==='sequence'&&!ranges.length)state='resolved';
    else if(recheck&&['queued','reading'].includes(recheck.state))state='repairing';
    else if(recheck&&['completed','failed'].includes(recheck.state)&&(kind==='sequence'?recheck.scannedThroughSeq>=(ranges.at(-1)?.[1]??0):!!loss&&Date.parse(loss.detectedAt)<=recheck.finishedAt!))state='unrecoverable';
    else if(kind==='sequence'&&source.repair?.phase==='exhausted')state='unrecoverable';
    else if(kind==='sequence'&&source.repair&&['waiting','reading'].includes(source.repair.phase))state='repairing';
    if(old?.state==='resolved'&&state==='resolved')continue;
    const at=new Date(Math.max(now,old?Date.parse(old.updatedAt):0)).toISOString();
    const report:SourceGapReport={protocolVersion:1,scope,reportSeq:this.last(hostId)+1,gapId:old?.gapId??randomUUID(),revision:(old?.revision??0)+1,kind,state,detectedAt:old?.detectedAt??at,updatedAt:at,ranges:kind==='sequence'?ranges:null,source,recheck};
    const semantics=(r:SourceGapReport)=>JSON.stringify({state:r.state,ranges:r.ranges,source:r.source,recheck:r.recheck});
    if(old&&semantics(old)===semantics(report))continue;
    const parsed=parseSourceGapReport(report);
    this.db.prepare('INSERT INTO host_gap_reports VALUES(?,?,?,?,?)').run(hostId,parsed.reportSeq,parsed.gapId,kind,JSON.stringify(parsed));
    this.db.prepare('INSERT INTO host_gap_stream VALUES(?,?,0) ON CONFLICT(host_id) DO UPDATE SET last_seq=excluded.last_seq').run(hostId,parsed.reportSeq);
   }
   if(own)this.db.exec('COMMIT');
  }catch(error){if(own)this.db.exec('ROLLBACK');throw error;}
 }
 page(hostId:string,afterSeq:number,limit=4):SourceGapPage {
  const scope=this.scope(hostId),lastSeq=this.last(hostId);
  if(!Number.isSafeInteger(afterSeq)||afterSeq<0||afterSeq>lastSeq||!Number.isSafeInteger(limit)||limit<1||limit>4)throw Error('invalid_source_gap');
  const reports:SourceGapReport[]=[];let bytes=0;
  for(const row of this.db.prepare('SELECT record FROM host_gap_reports WHERE host_id=? AND seq>? ORDER BY seq LIMIT ?').all(hostId,afterSeq,limit)){
   const text=String(row.record);if(reports.length&&bytes+Buffer.byteLength(text)>512*1024)break;
   if(Buffer.byteLength(text)>512*1024)throw Error('source_gap_limit');
   const report=parseSourceGapReport(JSON.parse(text));if(report.reportSeq!==afterSeq+reports.length+1)throw Error('source_gap_conflict');
   reports.push(report);bytes+=Buffer.byteLength(text);
  }
  if(!reports.length&&afterSeq<lastSeq)throw Error('source_gap_conflict');
  return {protocolVersion:1,scope,afterSeq,nextSeq:afterSeq+reports.length,lastSeq,reports};
 }
 acknowledge(hostId:string,value:unknown):SourceGapReceipt {
  const receipt=parseSourceGapReceipt(value),scope=this.scope(hostId);
  if(!sameHostScope(receipt.scope,scope))throw Error('event_scope_mismatch');
  const own=!this.db.isTransaction;if(own)this.db.exec('BEGIN IMMEDIATE');
  try{
   const last=this.last(hostId),through=receipt.receivedThroughSeq;
   if(through>last||Number(this.db.prepare('SELECT count(*) n FROM host_gap_reports WHERE host_id=? AND seq<=?').get(hostId,through)!.n)!==through)throw Error('source_gap_conflict');
   if(last)this.db.prepare('UPDATE host_gap_stream SET acked_seq=max(acked_seq,?) WHERE host_id=?').run(through,hostId);
   if(own)this.db.exec('COMMIT');return receipt;
  }catch(error){if(own)this.db.exec('ROLLBACK');throw error;}
 }
}
