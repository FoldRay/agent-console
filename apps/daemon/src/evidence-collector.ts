import {join} from 'node:path';
import {HostJournal,readApprovalEvidence} from '@agent-console/local-runtime';
import type {DaemonStore} from '@agent-console/local-runtime';
/** At most four Hosts, one page per independent stream. Never launches or replays an Agent. */
export function collectExecutionEvidence(store:DaemonStore,signal:AbortSignal,now=Date.now()):void {
 for(const id of store.executionEvidence.claim(now)){
  if(signal.aborted)break;const host=store.hosts().find(h=>h.scope.hostInstanceId===id);if(!host)continue;let journal:HostJournal|undefined;
  try{
   journal=new HostJournal(join(host.stateDirectory,'events.sqlite'),host.scope,true);
   if(!journal.evidenceSupported()){store.executionEvidence.finish(id,'unsupported',now);continue;}
   const manifest=journal.evidenceManifest();if(!manifest){store.executionEvidence.finish(id,'waiting',now);continue;}
   const seal=journal.readSeal();if(!seal)throw Error('evidence_conflict');store.executionEvidence.observe(id,manifest,seal);
   let copy=store.executionEvidence.get(id)!;
   if(copy.controlThrough<manifest.finalSeq)store.executionEvidence.receive(id,'control',journal.evidencePage(copy.controlThrough));
   copy=store.executionEvidence.get(id)!;
   // Check the independently sealed approvals even when there are zero interactions.
   if(copy.approvalThrough<manifest.approvals.finalSeq||manifest.approvals.finalSeq===0){const approval=readApprovalEvidence(join(host.stateDirectory,'approvals.sqlite'),host.scope,copy.approvalThrough);if(JSON.stringify(approval.seal)!==JSON.stringify(manifest.approvals))throw Error('evidence_conflict');store.executionEvidence.receive(id,'approval',approval.page,approval.seal);}
   store.executionEvidence.finish(id,'progress',now);
  }catch(error){
   const conflict=error instanceof Error&&['evidence_conflict','scope_mismatch','invalid_execution_evidence','control_evidence_gap','approval_evidence_gap'].includes(error.message);
   store.executionEvidence.finish(id,conflict?'conflict':'unavailable',now);
  }finally{journal?.close();}
 }
}
