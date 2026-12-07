import {join} from 'node:path';
import {HostJournal} from '@agent-console/local-runtime';
import type {DaemonStore,RegisteredHost} from '@agent-console/local-runtime';
import type {SourceRecheck} from '@agent-console/contracts';
/** Read only the original journal; ingest keeps original scope and sequence identities. */
export function recheckSource(store:DaemonStore,host:RegisteredHost,request:SourceRecheck,signal:AbortSignal,now:()=>number=Date.now):void {
 let journal:HostJournal|undefined,readingSource=false;
 const read=<T>(fn:()=>T):T=>{readingSource=true;const value=fn();readingSource=false;return value;};
 try{
  journal=read(()=>new HostJournal(join(host.stateDirectory,'events.sqlite'),host.scope,true));
  let current=request;
  for(let page=0;page<8&&!signal.aborted&&['queued','reading'].includes(current.state);page++){
   const window=read(()=>journal!.eventWindow(current.scannedThroughSeq,64));
   if(window.nextSeq===window.afterSeq&&window.nextSeq<window.lastSeq)throw Error('invalid_event_window');
   const received=store.ingestWindow(host.scope.hostInstanceId,window,undefined,now());
   const loss=read(()=>journal!.observationLoss());if(loss)store.receiveObservationLoss(host.scope.hostInstanceId,loss);
   if(window.nextSeq===window.lastSeq){
    const seal=read(()=>journal!.readSeal());if(seal&&(seal.protocolVersion===2||received.receivedThroughSeq===seal.finalSeq))store.acceptSeal(host.scope.hostInstanceId,seal);
   }
   current=store.sourceRechecks.progress(request.requestId,window.afterSeq,window.nextSeq,window.lastSeq,received.receivedThroughSeq,!!loss,now());
  }
 }catch(error){
  if(!readingSource&&error instanceof Error&&'code' in error&&String(error.code).startsWith('ERR_SQLITE'))throw error;
  const conflict=error instanceof Error&&['scope_mismatch','event_scope_mismatch','event_conflict','seal_conflict','observation_loss_conflict','invalid_event_window','observation_window_unsupported','invalid_recheck_window'].includes(error.message);
  store.sourceRechecks.failedRead(request.requestId,conflict,now());
 }finally{journal?.close();}
}
