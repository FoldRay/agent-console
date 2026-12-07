import type {DatabaseSync} from 'node:sqlite';
import {parseSourceGapPage,parseSourceGapReceipt,sameHostScope} from '@agent-console/contracts';
import type {HostScope,SourceGapReport,SourceGapReceipt,DemoCall} from '@agent-console/contracts';
import type {DemoStore,DemoRun,DemoTask} from './demo-store.ts';
import {beginDomainTransaction} from './transaction.ts';
interface GapStream {scope:HostScope;cursor:number;lastSeq:number;pendingAck:boolean;nextPollAt:number;error:null|'source_unavailable'|'source_gap_conflict'}
export class SourceGapReports {
 private db:DatabaseSync;
 constructor(db:DatabaseSync){this.db=db;db.exec(`
  CREATE TABLE IF NOT EXISTS observation_source_gap_stream(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,record TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS observation_source_gap_reports(task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,seq INTEGER NOT NULL,kind TEXT NOT NULL,gap_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(attempt_id,seq));
 `);}
 private scope(taskId:string,attemptId:string):HostScope {const row=this.db.prepare('SELECT record FROM demo_attempts WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);const scope=row?JSON.parse(String(row.record)).command?.command?.scope:null;if(!scope)throw Error('event_scope_mismatch');return scope;}
 get(taskId:string,attemptId:string):GapStream|null {const row=this.db.prepare('SELECT record FROM observation_source_gap_stream WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);return row?JSON.parse(String(row.record)):null;}
 private save(taskId:string,r:GapStream){this.db.prepare('INSERT INTO observation_source_gap_stream VALUES(?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET record=excluded.record').run(taskId,r.scope.attemptId,JSON.stringify(r));}
 observe(taskId:string,attemptId:string,lastSeq:number,now=Date.now()):void {
  if(!Number.isSafeInteger(lastSeq)||lastSeq<0)throw Error('invalid_source_gap');
  const scope=this.scope(taskId,attemptId),r=this.get(taskId,attemptId)??{scope,cursor:0,lastSeq:0,pendingAck:false,nextPollAt:now,error:null};
  r.lastSeq=Math.max(r.lastSeq,lastSeq);this.save(taskId,r);
 }
 wake(taskId:string,attemptId:string):void {const r=this.get(taskId,attemptId);if(r&&r.error!=='source_gap_conflict'){r.pendingAck=true;r.nextPollAt=0;this.save(taskId,r);}}
 receive(taskId:string,attemptId:string,value:unknown):SourceGapReceipt {
  const page=parseSourceGapPage(value),scope=this.scope(taskId,attemptId);
  if(!sameHostScope(scope,page.scope))throw Error('event_scope_mismatch');
  const tx=beginDomainTransaction(this.db);try{
   const stream=this.get(taskId,attemptId)??{scope,cursor:0,lastSeq:0,pendingAck:false,nextPollAt:0,error:null};
   if(stream.error==='source_gap_conflict'||page.afterSeq>stream.cursor)throw Error('source_gap_conflict');
   for(const report of page.reports){
    const old=this.db.prepare('SELECT record FROM observation_source_gap_reports WHERE attempt_id=? AND seq=?').get(attemptId,report.reportSeq);
    if(old){if(String(old.record)!==JSON.stringify(report))throw Error('source_gap_conflict');continue;}
    if(report.reportSeq!==stream.cursor+1)throw Error('source_gap_conflict');
    const priorRow=this.db.prepare('SELECT record FROM observation_source_gap_reports WHERE attempt_id=? AND kind=? ORDER BY seq DESC LIMIT 1').get(attemptId,report.kind),prior:SourceGapReport|null=priorRow?JSON.parse(String(priorRow.record)):null;
    if(prior?(report.gapId!==prior.gapId||report.revision!==prior.revision+1||report.detectedAt!==prior.detectedAt||report.updatedAt<prior.updatedAt||report.source.scannedThroughSeq<prior.source.scannedThroughSeq):report.revision!==1)throw Error('source_gap_conflict');
    const other=this.db.prepare('SELECT 1 FROM observation_source_gap_reports WHERE attempt_id=? AND gap_id=? AND kind<>?').get(attemptId,report.gapId,report.kind);if(other)throw Error('source_gap_conflict');
    this.db.prepare('INSERT INTO observation_source_gap_reports VALUES(?,?,?,?,?,?)').run(taskId,attemptId,report.reportSeq,report.kind,report.gapId,JSON.stringify(report));stream.cursor=report.reportSeq;
   }
   stream.lastSeq=Math.max(stream.lastSeq,page.lastSeq);stream.pendingAck=true;stream.error=null;this.save(taskId,stream);tx.commit();
   return {protocolVersion:1,scope,receivedThroughSeq:stream.cursor};
  }catch(error){tx.rollback();throw error;}
 }
 finish(taskId:string,attemptId:string,error:GapStream['error'],acknowledgedThrough?:number,now=Date.now()):void {
  const r=this.get(taskId,attemptId);if(!r)return;
  if(r.error==='source_gap_conflict'&&error!=='source_gap_conflict')return;
  r.error=error;r.nextPollAt=now+30000;r.pendingAck=!!error||acknowledgedThrough===undefined||acknowledgedThrough<r.cursor;this.save(taskId,r);
 }
 summary(taskId:string,attemptId:string){const r=this.get(taskId,attemptId);return r?{receivedReports:r.cursor,knownReports:r.lastSeq,pendingAck:r.pendingAck,error:r.error}:null;}
 history(taskId:string,attemptId:string,after=0,limit=4){
  this.scope(taskId,attemptId);if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>4)throw Error('invalid_source_gap');
  const reports=this.db.prepare('SELECT record FROM observation_source_gap_reports WHERE task_id=? AND attempt_id=? AND seq>? ORDER BY seq LIMIT ?').all(taskId,attemptId,after,limit+1).map(r=>JSON.parse(String(r.record)) as SourceGapReport);
  const items=reports.slice(0,limit);return {items,nextAfterSeq:reports.length>limit?items.at(-1)!.reportSeq:null};
 }
 claim(now=Date.now()):Array<{runId:string;taskId:string;attemptId:string}> {
  const tx=beginDomainTransaction(this.db);try{
   const rows=this.db.prepare(`SELECT a.run_id,s.task_id,s.attempt_id,s.record FROM observation_source_gap_stream s JOIN demo_attempts a USING(task_id,attempt_id)
    WHERE (json_extract(s.record,'$.pendingAck')=1 OR json_extract(s.record,'$.cursor')<json_extract(s.record,'$.lastSeq'))
    AND coalesce(json_extract(s.record,'$.error'),'')<>'source_gap_conflict' AND json_extract(s.record,'$.nextPollAt')<=?
    ORDER BY json_extract(s.record,'$.nextPollAt'),s.rowid LIMIT 4`).all(now);
   for(const row of rows){const r=JSON.parse(String(row.record)) as GapStream;r.nextPollAt=now+30000;this.save(String(row.task_id),r);}
   tx.commit();return rows.map(r=>({runId:String(r.run_id),taskId:String(r.task_id),attemptId:String(r.attempt_id)}));
  }catch(error){tx.rollback();throw error;}
 }
}
type Rpc={online():boolean;call(call:DemoCall):Promise<any>};
/** Commit reports before acknowledging them. Neither operation acknowledges a mapped event. */
export async function syncSourceGapReports(store:DemoStore,taskId:string,attemptId:string,rpc:Rpc,now=Date.now()):Promise<void>{
 const stream=store.sourceGapReports.get(taskId,attemptId);if(!stream||stream.error==='source_gap_conflict')return;
 try{
  if(!rpc.online())throw Error('source_unavailable');
  const page=await rpc.call({operation:'task.observation.gaps',payload:{taskId,attemptId,afterSeq:stream.cursor,limit:4}});
  const receipt=store.sourceGapReports.receive(taskId,attemptId,page);
  const acknowledged=parseSourceGapReceipt(await rpc.call({operation:'task.observation.gaps.ack',payload:{taskId,attemptId,receipt}}));
  if(!sameHostScope(acknowledged.scope,receipt.scope)||acknowledged.receivedThroughSeq!==receipt.receivedThroughSeq)throw Error('source_gap_conflict');
  store.sourceGapReports.finish(taskId,attemptId,null,receipt.receivedThroughSeq,now);
 }catch(error){
  if(error instanceof Error&&error.message==='worker_lease_lost')throw error;
  const conflict=error instanceof Error&&['source_gap_conflict','invalid_source_gap','event_scope_mismatch'].includes(error.message);
  store.sourceGapReports.finish(taskId,attemptId,conflict?'source_gap_conflict':'source_unavailable',undefined,now);
  if(conflict)store.observation.record(taskId,attemptId,'event_conflict',store.attempt(taskId,attemptId).cursor??0,null,now);
 }
}
export async function transferSourceGapReports(store:DemoStore,connection:(run:DemoRun,task:DemoTask)=>Rpc,now=Date.now()):Promise<void>{
 for(const item of store.sourceGapReports.claim(now)){
  const run=store.get(item.runId),task=run.tasks.find(t=>t.id===item.taskId);if(!task)continue;
  try{await syncSourceGapReports(store,item.taskId,item.attemptId,connection(run,task),now);}
  catch(error){if(error instanceof Error&&error.message==='worker_lease_lost')throw error;store.sourceGapReports.finish(item.taskId,item.attemptId,'source_unavailable',undefined,now);}
 }
}
