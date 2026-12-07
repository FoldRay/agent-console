import {HostControlError, parseObservationWindow} from '@agent-console/contracts';
import type {ObservationWindow} from '@agent-console/contracts';
import type {DaemonStore} from '@agent-console/local-runtime';

/** Forward collection and bounded historical repair have independent durable cursors. */
export async function collectSourceWindows(store:DaemonStore,hostId:string,
  read:(afterSeq:number)=>Promise<ObservationWindow>|ObservationWindow,
  signal:AbortSignal,now:()=>number=Date.now):Promise<void>{
  const fetch=async(afterSeq:number)=>{
    const page=parseObservationWindow(await read(afterSeq));
    if(page.afterSeq!==afterSeq)throw new HostControlError('invalid_event_window');
    return page;
  };
  for(let pages=0;pages<8&&!signal.aborted;pages++){
    const after=store.sourceCollection(hostId).scannedThroughSeq,page=await fetch(after);
    if(signal.aborted)return;
    store.ingestWindow(hostId,page,undefined,now());
    if(page.nextSeq===page.lastSeq)break;
    if(page.nextSeq===after)throw new HostControlError('invalid_event_window');
  }
  for(let pages=0;pages<4&&!signal.aborted;pages++){
    const repair=store.claimSourceRepair(hostId,now());
    if(!repair)return;
    try{
      const page=await fetch(repair.afterSeq);
      if(signal.aborted)return;
      store.ingestWindow(hostId,page,repair.attempts,now());
      if(page.nextSeq===repair.afterSeq&&page.nextSeq<repair.targetSeq)throw new HostControlError('invalid_event_window');
    }catch(error){store.failSourceRepair(hostId,repair.attempts,now());throw error;}
  }
}
