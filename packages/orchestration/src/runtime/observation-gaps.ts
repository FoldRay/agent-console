import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {ObservationGap,ObservationGapSummary,ObservationGapHistory,ObservationSourceSnapshot,ObservationRecheck} from '@agent-console/contracts';
import {beginDomainTransaction} from './transaction.ts';

/** Missing ranges are computed against committed events, never a source's claimed ACK. */
export class ObservationGaps {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS observation_gaps(
      gap_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, kind TEXT NOT NULL,
      record TEXT NOT NULL, UNIQUE(attempt_id,kind));
      CREATE TABLE IF NOT EXISTS observation_gap_history(
        gap_id TEXT NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(gap_id,revision));
      CREATE TABLE IF NOT EXISTS observation_gap_backfill(attempt_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS observation_gap_scans(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,ranges TEXT NOT NULL);`);
  }
  recordWindow(taskId: string, attemptId: string, after: number, through: number): void {
    if(!Number.isSafeInteger(after)||!Number.isSafeInteger(through)||after<0||through<after||through>10000)throw Error('invalid_gap_window');
    if(after===through)return;
    const row=this.db.prepare('SELECT ranges FROM observation_gap_scans WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    const ranges:[number,number][]=row?JSON.parse(String(row.ranges)):[];
    ranges.push([after+1,through]);ranges.sort((a,b)=>a[0]-b[0]);
    const merged:[number,number][]=[];
    for(const range of ranges){const tail=merged.at(-1);if(tail&&range[0]<=tail[1]+1)tail[1]=Math.max(tail[1],range[1]);else merged.push([...range]);}
    this.db.prepare('INSERT INTO observation_gap_scans VALUES(?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET ranges=excluded.ranges').run(taskId,attemptId,JSON.stringify(merged));
  }
  private records(taskId: string, attemptId: string): ObservationGap[] {
    return this.db.prepare('SELECT record FROM observation_gaps WHERE task_id=? AND attempt_id=? ORDER BY kind').all(taskId,attemptId).map(row=>JSON.parse(String(row.record)));
  }
  summary(taskId: string, attemptId: string): ObservationGapSummary[] {
    return this.records(taskId,attemptId).map(g=>({gapId:g.gapId,kind:g.kind,state:g.state,revision:g.revision,
      missingCount:g.ranges===null?null:g.ranges.reduce((sum,[a,b])=>sum+b-a+1,0),rangeCount:g.ranges?.length??0,updatedAt:g.updatedAt}));
  }
  history(taskId: string, attemptId: string, gapId: string, after=0, limit=8): ObservationGapHistory {
    if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>16)throw Error('invalid_gap_query');
    if(!this.db.prepare('SELECT 1 FROM observation_gaps WHERE gap_id=? AND task_id=? AND attempt_id=?').get(gapId,taskId,attemptId))throw Error('gap_not_found');
    const records=this.db.prepare('SELECT record FROM observation_gap_history WHERE gap_id=? AND revision>? ORDER BY revision LIMIT ?').all(gapId,after,limit+1).map(r=>JSON.parse(String(r.record)) as ObservationGap);
    const items=records.slice(0,limit);
    return {items,nextAfterRevision:records.length>limit?items.at(-1)!.revision:null};
  }
  reconcile(taskId: string, attemptId: string, now=Date.now()): void {
    const tx=beginDomainTransaction(this.db);
    try {
      if(!this.db.prepare('SELECT 1 FROM demo_attempts WHERE task_id=? AND attempt_id=?').get(taskId,attemptId))throw Error('observation_scope_mismatch');
      const sourceRow=this.db.prepare('SELECT record FROM observation_sources WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
      const source:ObservationSourceSnapshot|null=sourceRow?JSON.parse(String(sourceRow.record)):null;
      const recheckRow=this.db.prepare('SELECT record FROM observation_rechecks WHERE task_id=? AND attempt_id=? ORDER BY rowid DESC LIMIT 1').get(taskId,attemptId);
      const recheck:ObservationRecheck|null=recheckRow?JSON.parse(String(recheckRow.record)):null;
      const scanRow=this.db.prepare('SELECT ranges FROM observation_gap_scans WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
      const scannedRanges:[number,number][]=scanRow?JSON.parse(String(scanRow.ranges)):[];
      const scanned=scannedRanges.at(-1)?.[1]??0;
      const received=new Set(this.db.prepare('SELECT seq FROM demo_events WHERE task_id=? AND attempt_id=? AND seq<=?').all(taskId,attemptId,scanned).map(row=>Number(row.seq)));
      const ranges:[number,number][]=[];
      for(const [start,end] of scannedRanges)for(let seq=start;seq<=end;seq++){
        if(received.has(seq))continue;
        const tail=ranges.at(-1);if(tail&&tail[1]+1===seq)tail[1]=seq;else ranges.push([seq,seq]);
      }
      const old=this.records(taskId,attemptId),at=new Date(now).toISOString();
      for(const kind of ['sequence','native_stream'] as const) {
        const prior=old.find(g=>g.kind===kind),loss=source?.source.loss;
        if(kind==='sequence'&&!ranges.length&&!prior||kind==='native_stream'&&!loss&&!prior)continue;
        let state:ObservationGap['state']='open',reason:ObservationGap['reason']=kind==='sequence'?'records_missing':'native_impact_unknown';
        const repair=source?.source.repair,activeRecheck=recheck&&['queued','collecting'].includes(recheck.state);
        const covered=kind==='sequence'&&repair&&repair.targetSeq>=(ranges.at(-1)?.[1]??0);
        if(kind==='sequence'&&!ranges.length){state='resolved';reason='records_restored';}
        else if(activeRecheck)state='repairing';
        else if(recheck&&['completed','failed'].includes(recheck.state)&&(
          kind==='native_stream'||(recheck.node?.scannedThroughSeq??0)>=(ranges.at(-1)?.[1]??0))) {state='unrecoverable';reason=kind==='sequence'?'recheck_incomplete':'native_impact_unknown';}
        else if(covered&&repair?.phase==='exhausted'){state='unrecoverable';reason='repair_budget_exhausted';}
        else if(covered&&repair&&['waiting','reading'].includes(repair.phase))state='repairing';
        // A stale/no-source report cannot reopen a finished repair round. Actual records may resolve it.
        if(prior?.state==='unrecoverable'&&state==='open'){state='unrecoverable';reason=prior.reason;}
        if(prior?.state==='resolved'&&state==='resolved')continue;
        const value:ObservationGap={gapId:prior?.gapId??randomUUID(),taskId,attemptId,kind,revision:(prior?.revision??0)+1,
          state,detectedAt:prior?.detectedAt??at,updatedAt:at,ranges:kind==='sequence'?ranges:null,reason,
          evidence:{scannedThroughSeq:scanned,sourceRevision:source?.revision??null,lossId:kind==='native_stream'?loss?.lossId??prior?.evidence.lossId??null:null,recheckId:recheck?.requestId??null}};
        const semantics=(g:ObservationGap)=>JSON.stringify({state:g.state,ranges:g.ranges,reason:g.reason,evidence:g.evidence});
        if(prior&&semantics(prior)===semantics(value))continue;
        this.db.prepare('INSERT INTO observation_gaps VALUES(?,?,?,?,?) ON CONFLICT(gap_id) DO UPDATE SET record=excluded.record').run(value.gapId,taskId,attemptId,kind,JSON.stringify(value));
        this.db.prepare('INSERT INTO observation_gap_history VALUES(?,?,?)').run(value.gapId,value.revision,JSON.stringify(value));
      }
      tx.commit();
    } catch(error) {tx.rollback();throw error;}
  }
  /** Existing material is inspected once, by the worker, at most four Attempts per turn. */
  backfill(now=Date.now()): void {
    const rows=this.db.prepare(`SELECT a.task_id,a.attempt_id FROM demo_attempts a
      WHERE NOT EXISTS(SELECT 1 FROM observation_gap_backfill b WHERE b.attempt_id=a.attempt_id)
      ORDER BY a.rowid LIMIT 4`).all();
    for(const row of rows){
      const tx=beginDomainTransaction(this.db);
      try{this.reconcile(String(row.task_id),String(row.attempt_id),now);this.db.prepare('INSERT INTO observation_gap_backfill VALUES(?)').run(String(row.attempt_id));tx.commit();}
      catch(error){tx.rollback();throw error;}
    }
  }
}
