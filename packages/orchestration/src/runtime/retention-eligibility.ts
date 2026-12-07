import type {DemoRun,DemoStore} from './demo-store.ts';
import {terminal} from './demo-store.ts';

/** Runs sharing parent/child results remain one retention unit until every member is terminal. */
function group(store:DemoStore,runId:string):DemoRun[]|null {
  const ids=new Set([runId]);let changed=true;
  while(changed){changed=false;for(const run of store.runs.values()){
    const linked=[run.id,...(run.kind==='workflow'&&run.parent?[run.parent.runId]:[]),...(run.kind==='supervisor'?(run.supervisor.childRuns??[]).map(r=>r.runId):[])];
    if(linked.some(id=>ids.has(id)))for(const id of linked)if(!ids.has(id)){ids.add(id);changed=true;}
  }}
  const runs=[...ids].map(id=>store.findRun(id));return runs.every((r):r is DemoRun=>!!r)?runs:null;
}
function stopped(store:DemoStore,run:DemoRun,now:number):boolean {
  if(!terminal.has(run.state)||run.tasks.some(t=>!terminal.has(t.state)))return false;
  for(const task of run.tasks){
    // An allowed same-session retry still references this run's results.
    if(task.state==='failed'&&Math.max(Date.parse(task.recovery?.deadline??'')||0,(Date.parse(task.command?.command?.issuedAt??'')||0)+(task.command?.execution?.executionTimeoutMs??0))>now)return false;
    if(task.node.api){
      if(!task.external)continue;
      if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_jobs'").get())return false;
      const jobs=store.db.prepare('SELECT record FROM external_jobs WHERE task_id=?').all(task.id);
      if(!jobs.length||jobs.some(row=>!['succeeded','failed','cancelled'].includes(JSON.parse(String(row.record)).state)))return false;
      continue;
    }
    if(!task.command)continue;
    const rows=store.db.prepare('SELECT attempt_id,record FROM demo_attempts WHERE run_id=? AND task_id=?').all(run.id,task.id);
    if(!rows.length)return false;
    for(const row of rows){
      const attempt=JSON.parse(String(row.record));if(attempt.startRequested===false)continue;
      if(!terminal.has(attempt.state))return false;
      const id=String(row.attempt_id),seal=store.seals.get(task.id,id),stoppedAt=store.sources.get(task.id,id)?.source.stop?.receipt?.stoppedAt;
      if(['native_stop_unconfirmed','native_shutdown_failed','native_exit_timeout'].includes(attempt.error)&&seal?.seal.protocolVersion!==2&&!stoppedAt)return false;
      if(seal?.seal.protocolVersion===2||seal?.verifiedAt||stoppedAt||store.executionEvidence.summary(task.id,id)?.assessment?.state==='verified')continue;
      return false;
    }
  }
  return true;
}

export function retentionRunDeadline(store:DemoStore,runId:string,days:number,now:number):number|null {
  if(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_controls'").get()&&store.db.prepare("SELECT 1 FROM orchestration_controls WHERE state='pending' LIMIT 1").get())return null;
  const runs=group(store,runId);
  if(!runs||!runs.every(run=>stopped(store,run,now)))return null;
  const expiresAt=Math.max(...runs.map(run=>Date.parse(run.updatedAt)))+days*86400000;
  return Number.isSafeInteger(expiresAt)&&expiresAt<=now?expiresAt:null;
}
