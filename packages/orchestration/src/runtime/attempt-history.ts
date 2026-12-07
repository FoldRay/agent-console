import {effectiveToolProfile} from '@agent-console/contracts';
import type {DatabaseSync} from 'node:sqlite';
import {parseHostScope,sameHostScope,parseRegisteredStart,parseArtifactOutputs} from '@agent-console/contracts';
import type {DemoRun,DemoTask} from './demo-store.ts';

export type AttemptSnapshot = Pick<DemoTask,'evidenceReview'|'evidenceClosure'|'command'|'state'|'cursor'|'input'|'error'|'sessionId'|'approvals'|'decisions'|'artifact'|'artifactCollectionId'|'archiveDeadline'|'approvalSources'|'observedAt'|'startRequested'|'recoveryRejection'|'manualApprovalRequired'>;
export function attemptScope(task: Pick<DemoTask,'command'>) {
  if(!task.command)return null;
  try{return parseHostScope(task.command.command.scope);}catch{throw new Error('attempt_scope_invalid');}
}
export function attemptSnapshot(task:DemoTask):AttemptSnapshot {
  const {evidenceReview,evidenceClosure,command,state,cursor,input,error,sessionId,approvals,decisions,artifact,artifactCollectionId,archiveDeadline,approvalSources,observedAt,startRequested,recoveryRejection,manualApprovalRequired}=task;
  return {...(evidenceReview?{evidenceReview}:{}),...(evidenceClosure?{evidenceClosure}:{}),command,state:task.recovery?.failedAttemptId===command?.command?.scope?.attemptId?'failed':state,cursor,input,error:task.recovery?.failedAttemptId===command?.command?.scope?.attemptId?task.recovery?.reason??error:error,sessionId,approvals,decisions,artifact,
    ...(manualApprovalRequired===undefined?{}:{manualApprovalRequired}),...(recoveryRejection?{recoveryRejection}:{}),...(artifactCollectionId===undefined?{}:{artifactCollectionId}),...(archiveDeadline===undefined?{}:{archiveDeadline}),
    ...(approvalSources===undefined?{}:{approvalSources}),...(observedAt===undefined?{}:{observedAt}),...(startRequested===undefined?{}:{startRequested})};
}
export function saveAttempt(db:DatabaseSync,runId:string,task:DemoTask) {
  const scope=attemptScope(task);if(!scope)return;
  const prior=db.prepare('SELECT run_id,task_id,record FROM demo_attempts WHERE attempt_id=?').get(scope.attemptId);
  if(prior&&(prior.run_id!==runId||prior.task_id!==task.id||JSON.stringify(JSON.parse(String(prior.record)).command)!==JSON.stringify(task.command)))throw new Error('attempt_binding_conflict');
  db.prepare('INSERT INTO demo_attempts(run_id,task_id,attempt_id,record) VALUES(?,?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET record=excluded.record')
    .run(runId,task.id,scope.attemptId,JSON.stringify(attemptSnapshot(task)));
}
export function assertAttemptTransitions(db:DatabaseSync,run:DemoRun) {
  const row=db.prepare('SELECT record FROM demo_runs WHERE id=?').get(run.id);if(!row)throw new Error('run_not_found');
  const prior=JSON.parse(String(row.record)) as DemoRun;
  if(JSON.stringify(prior.recoveryPolicy)!==JSON.stringify(run.recoveryPolicy))throw new Error('recovery_policy_conflict');
  for(const task of run.tasks) {
    const old=prior.tasks.find(t=>t.id===task.id),before=old&&attemptScope(old),after=attemptScope(task);
    if(!before||before.attemptId===after?.attemptId)continue;
    if(!after||!old||old.evidenceClosure||task.evidenceClosure||run.cancelRequested||!['failed','recovering'].includes(old.state))throw new Error('attempt_transition_invalid');
    const next=parseRegisteredStart(task.command),previous=old.command,ref=next.recovery;
    const contract=(execution:typeof next.execution)=>JSON.stringify({toolProfile:effectiveToolProfile(execution.toolProfile),allowedFiles:[...execution.allowedFiles].sort(),outputs:parseArtifactOutputs(execution.outputs),skills:execution.skills??[]});
    if(!ref||ref.priorCommandId!==previous.command.commandId||ref.priorAttemptId!==before.attemptId||!old.sessionId||ref.nativeSessionId!==old.sessionId||next.taskId!==task.id||
      next.registrationId!==previous.registrationId||next.expectedRevision!==previous.expectedRevision||
      next.command.commandId===previous.command.commandId||contract(next.execution)!==contract(previous.execution)||next.execution.executionTimeoutMs>previous.execution.executionTimeoutMs||
      after.hostInstanceId===before.hostInstanceId||after.sessionBindingId===before.sessionBindingId||
      JSON.stringify(task.workspace)!==JSON.stringify(old.workspace)||JSON.stringify(task.executionTarget)!==JSON.stringify(old.executionTarget)||JSON.stringify(task.node)!==JSON.stringify(old.node)||
      task.state!=='dispatching'||task.startRequested!==false||task.cursor!==0||Object.keys(task.approvals).length||Object.keys(task.decisions).length||Object.keys(task.approvalSources??{}).length||task.approvalTimeoutAcknowledged||task.error!==null||task.artifact||task.artifactCollectionId||task.archiveDeadline||task.sessionId||task.observedAt)throw new Error('attempt_transition_invalid');
  }
}

/** Migrate all legacy rows in one transaction; unresolved ownership aborts startup. */
export function initializeAttemptHistory(db:DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS demo_attempts(run_id TEXT NOT NULL,task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,record TEXT NOT NULL); CREATE INDEX IF NOT EXISTS demo_attempts_task ON demo_attempts(task_id);');
    const columns=db.prepare('PRAGMA table_info(demo_events)').all();
    if(!columns.some(c=>c.name==='attempt_id')) {
      const tasks=new Map<string,{runId:string;task:DemoTask}>();
      for(const row of db.prepare('SELECT record FROM demo_runs').all()) {
        const run=JSON.parse(String(row.record)) as DemoRun;
        for(const task of run.tasks){if(tasks.has(task.id))throw new Error('attempt_migration_ambiguous');tasks.set(task.id,{runId:run.id,task});saveAttempt(db,run.id,task);}
      }
      db.exec('CREATE TABLE demo_events_next(task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,seq INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(task_id,attempt_id,seq));');
      for(const row of db.prepare('SELECT task_id,seq,record FROM demo_events ORDER BY task_id,seq').iterate()) {
        const owner=tasks.get(String(row.task_id)),scope=owner&&attemptScope(owner.task);
        if(!scope)throw new Error('attempt_migration_unresolved');
        const event=JSON.parse(String(row.record));
        if(event.seq!==row.seq||event.seq>owner!.task.cursor)throw new Error('attempt_migration_inconsistent');
        if(event.type==='host.started'&&!sameHostScope(event,scope))throw new Error('attempt_migration_inconsistent');
        db.prepare('INSERT INTO demo_events_next VALUES(?,?,?,?)').run(row.task_id!,scope.attemptId,row.seq!,row.record!);
      }
      for(const {task} of tasks.values()) {
        const stats=db.prepare('SELECT count(*) AS n,min(seq) AS first,max(seq) AS last FROM demo_events_next WHERE task_id=?').get(task.id)!;
        if(stats.n!==task.cursor||(task.cursor>0&&(stats.first!==1||stats.last!==task.cursor)))throw new Error('attempt_migration_inconsistent');
      }
      db.exec('DROP TABLE demo_events; ALTER TABLE demo_events_next RENAME TO demo_events;');
    }
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
}
