import type {DatabaseSync} from 'node:sqlite';
import {parseObservationSource,sameHostScope} from '@agent-console/contracts';
import type {ObservationSourceSnapshot} from '@agent-console/contracts';
import {beginDomainTransaction} from './transaction.ts';

/** Last received source state; its revisions are observations, not an exhaustive source journal. */
export class ObservationSources {
  private db:DatabaseSync;
  private changed:((taskId:string,attemptId:string,now:number)=>void)|undefined;
  constructor(db:DatabaseSync,changed?:((taskId:string,attemptId:string,now:number)=>void)){
    this.changed=changed;
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS observation_sources(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observation_source_history(attempt_id TEXT NOT NULL,revision INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(attempt_id,revision));`);
  }
  get(taskId:string,attemptId:string):ObservationSourceSnapshot|null {
    const row=this.db.prepare('SELECT record FROM observation_sources WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    return row?JSON.parse(String(row.record)):null;
  }
  receive(taskId:string,value:unknown,now=Date.now()):ObservationSourceSnapshot {
    const source=parseObservationSource(value),scope=source.scope,transaction=beginDomainTransaction(this.db);
    try{
      const binding=this.db.prepare('SELECT task_id,record FROM demo_attempts WHERE attempt_id=?').get(scope.attemptId);
      if(!binding||binding.task_id!==taskId||!sameHostScope(JSON.parse(String(binding.record)).command?.command?.scope??{},scope))throw Error('event_scope_mismatch');
      const sealed=this.db.prepare('SELECT record FROM observation_seals WHERE task_id=? AND attempt_id=?').get(taskId,scope.attemptId);
      const seal=sealed?JSON.parse(String(sealed.record)).seal:null;
      if(source.loss&&seal?.protocolVersion===2&&JSON.stringify(source.loss)!==JSON.stringify(seal.loss))throw Error('seal_conflict');
      const old=this.get(taskId,scope.attemptId),prior=old?.source;
      if(prior?.loss){if(source.loss&&JSON.stringify(source.loss)!==JSON.stringify(prior.loss))throw Error('observation_loss_conflict');source.loss=prior.loss;}
      if(prior?.stop){
        if(source.stop&&source.stop.stopId!==prior.stop.stopId)throw Error('observation_stop_conflict');
        if(prior.stop.receipt&&source.stop?.receipt&&(prior.stop.receipt.acceptedAt!==source.stop.receipt.acceptedAt||prior.stop.receipt.stoppedAt&&source.stop.receipt.stoppedAt&&prior.stop.receipt.stoppedAt!==source.stop.receipt.stoppedAt))throw Error('observation_stop_conflict');
        if(!source.stop||prior.stop.receipt?.stoppedAt||prior.stop.receipt&&!source.stop.receipt)source.stop=prior.stop;
      }
      const r=source.repair,p=prior?.repair;
      if(r&&p&&r.startedAt===p.startedAt&&r.deadline!==p.deadline)throw Error('observation_source_conflict');
      const rewoundRepair=p&&(!r||r.startedAt<p.startedAt||r.startedAt===p.startedAt&&(
        r.attempts<p.attempts||p.phase==='resolved'&&r.phase!=='resolved'||
        p.phase==='exhausted'&&!['resolved','exhausted'].includes(r.phase)||
        r.attempts===p.attempts&&r.phase==='reading'&&p.phase==='reading'&&r.afterSeq<p.afterSeq));
      if(old&&(source.scannedThroughSeq<old.source.scannedThroughSeq||rewoundRepair)){
        if(!source.loss||prior?.loss){transaction.commit();return old;}
        Object.assign(source,prior,{loss:source.loss});
      }
      const changed=!old||JSON.stringify(parseObservationSource(prior))!==JSON.stringify(parseObservationSource(source)),at=new Date(now).toISOString();
      const snapshot:ObservationSourceSnapshot={revision:(old?.revision??0)+(changed?1:0),receivedAt:at,updatedAt:changed?at:old!.updatedAt,source:parseObservationSource(source)};
      this.db.prepare('INSERT INTO observation_sources VALUES(?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET record=excluded.record').run(taskId,scope.attemptId,JSON.stringify(snapshot));
      if(changed)this.db.prepare('INSERT INTO observation_source_history VALUES(?,?,?)').run(scope.attemptId,snapshot.revision,JSON.stringify(snapshot));
      this.changed?.(taskId,scope.attemptId,now);
      transaction.commit();return snapshot;
    }catch(error){transaction.rollback();throw error;}
  }
}
