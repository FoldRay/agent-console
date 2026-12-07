import type {DatabaseSync} from 'node:sqlite';
import {parseHostSeal,sameHostScope} from '@agent-console/contracts';
import type {HostScope,ObservationSealReceipt} from '@agent-console/contracts';
import type {ObservationSources} from './observation-sources.ts';
import type {ObservationIncidents} from './observation-incidents.ts';
import {beginDomainTransaction} from './transaction.ts';

/** Independently received boundaries and verification against the platform's own event copy. */
export class ObservationSeals {
  private db:DatabaseSync;
  private sources:ObservationSources;private incidents:ObservationIncidents;
  constructor(db:DatabaseSync,sources:ObservationSources,incidents:ObservationIncidents){
    this.db=db;this.sources=sources;this.incidents=incidents;
    db.exec('CREATE TABLE IF NOT EXISTS observation_seals(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,record TEXT NOT NULL)');
  }
  get(taskId:string,attemptId:string):ObservationSealReceipt|null {
    const row=this.db.prepare('SELECT record FROM observation_seals WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    return row?JSON.parse(String(row.record)):null;
  }
  receive(taskId:string,scope:HostScope,value:unknown):ObservationSealReceipt {
    const seal=parseHostSeal(value);
    if(!sameHostScope(scope,seal.scope))throw Error('event_scope_mismatch');
    const transaction=beginDomainTransaction(this.db);
    try{
      const binding=this.db.prepare('SELECT task_id,record FROM demo_attempts WHERE attempt_id=?').get(scope.attemptId);
      if(!binding||binding.task_id!==taskId||!sameHostScope(JSON.parse(String(binding.record)).command?.command?.scope??{},scope))throw Error('event_scope_mismatch');
      const old=this.get(taskId,scope.attemptId);
      if(old&&JSON.stringify(old.seal)!==JSON.stringify(seal))throw Error('seal_conflict');
      if(seal.protocolVersion===2){
        const prior=this.sources.get(taskId,scope.attemptId)?.source;
        if(prior?.loss&&JSON.stringify(prior.loss)!==JSON.stringify(seal.loss))throw Error('seal_conflict');
        if(seal.loss){
          this.sources.receive(taskId,{...(prior??{protocolVersion:1,scope,scannedThroughSeq:0,repair:null,stop:null}),loss:seal.loss});
          this.incidents.record(taskId,scope.attemptId,'observation_failure',JSON.parse(String(binding.record)).cursor??0,null);
        }
      }
      const receipt=old??{seal,receivedAt:new Date().toISOString(),verifiedAt:null};
      if(!old)this.db.prepare('INSERT INTO observation_seals VALUES(?,?,?)').run(taskId,scope.attemptId,JSON.stringify(receipt));
      transaction.commit();return receipt;
    }catch(error){transaction.rollback();throw error;}
  }
  verify(taskId:string,attemptId:string):void {
    const transaction=beginDomainTransaction(this.db);
    try{
      const receipt=this.get(taskId,attemptId);
      if(!receipt||receipt.verifiedAt){transaction.commit();return;}
      const {seal}=receipt;
      const stats=this.db.prepare('SELECT count(*) n,min(seq) first,max(seq) last FROM demo_events WHERE task_id=? AND attempt_id=?').get(taskId,attemptId)!;
      if(Number(stats.last??0)>seal.finalSeq)throw Error('seal_conflict');
      if(stats.n!==seal.finalSeq||stats.first!==1||stats.last!==seal.finalSeq){transaction.commit();return;}
      const event=(seq:number)=>JSON.parse(String(this.db.prepare('SELECT record FROM demo_events WHERE task_id=? AND attempt_id=? AND seq=?').get(taskId,attemptId,seq)!.record));
      const first=event(1),exit=event(seal.exitSeq);
      if(first.type!=='host.started'||!sameHostScope(first,seal.scope)||exit.type!==(seal.protocolVersion===2?'host.failed':'native.exited'))throw Error('seal_conflict');
      this.db.prepare('UPDATE observation_seals SET record=? WHERE task_id=? AND attempt_id=?').run(JSON.stringify({...receipt,verifiedAt:new Date().toISOString()}),taskId,attemptId);
      transaction.commit();
    }catch(error){transaction.rollback();throw error;}
  }
}
