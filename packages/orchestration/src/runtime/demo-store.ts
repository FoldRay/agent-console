import {isDeepStrictEqual} from 'node:util';
import {NodeHistoryStore} from './node-history-store.ts';
import {EventHistory} from './event-history.ts';
import {PlatformExecutionEvidence} from './execution-evidence-store.ts';
import {SourceGapReports} from './source-gap-reports.ts';
import {ObservationGaps} from './observation-gaps.ts';
import {PlatformSourceRechecks} from './source-rechecks.ts';
import {ObservationIncidents} from './observation-incidents.ts';
import {ObservationSeals} from './observation-seals.ts';
import {LateObservationTransfers} from './late-observation.ts';
import {ObservationSources} from './observation-sources.ts';
import { beginDomainTransaction } from './transaction.ts';
import {recoveryPolicy} from './session-recovery.ts';
import type {RecoveryPolicy,TaskRecovery} from './session-recovery.ts';
import {attemptScope,initializeAttemptHistory,saveAttempt,assertAttemptTransitions} from './attempt-history.ts';
import type {AttemptSnapshot} from './attempt-history.ts';
import { dirname, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { parseSupervisorInput, sameHostScope, parseHostSeal, parseObservationWindow, sequenceRanges } from '@agent-console/contracts';
import type { ServiceCaller, SupervisorDefinition, SupervisorInput, ObservationReceipt } from '@agent-console/contracts';
import type { Version } from './demo-catalog.ts';
import type { SupervisorState } from './supervisor-state.ts';
import type { ExecutionTaskTarget } from './ports.ts';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DemoCatalog } from './demo-catalog.ts';
import { parseDemoWorkflow } from '@agent-console/workflow';
import type { DemoWorkflow, DemoNode } from '@agent-console/workflow';
import { ArtifactArchive } from './artifact-archive.ts';
export const terminal = new Set(['succeeded', 'failed', 'cancelled', 'skipped']);
export interface DemoTask {
  evidenceReview?:import('@agent-console/contracts').FailedEvidenceReview|null;
  evidenceClosure?:import('@agent-console/contracts').EvidenceClosure;
  external?:{attemptId:string;deadline:number;requestId?:string;archiveRetryAt?:number};
  recovery?:TaskRecovery; manualApprovalRequired?:boolean; recoveryRejection?:{reason:string;currentCommandId:string;confirmedAt:string};
  artifactCollectionId?: string; archiveDeadline?: string;
  executionTarget?: ExecutionTaskTarget;
  observedAt?: string;
  skillDeliveries?: { id: string; revision: number; directory: string; deliveredAt: string }[];
  approvalSources?: Record<string, 'policy' | 'user'>;
  approvalTimeoutAcknowledged?: boolean;
  id: string; startRequested?: boolean; purpose?: 'decision' | 'delegation'; roundId?: string; actionId?: string; inputTaskIds?: string[]; waitReason?: 'dependencies' | 'capacity' | 'resource' | null; node: DemoNode; state: string; cursor: number; command: any; workspace: any;
  approvals: Record<string, any>; decisions: Record<string, any>; artifact: { name: string; text: string; bytes: number; truncated?: boolean } | null;
  input: string | null; error: string | null; sessionId: string | null;
}
const unconfirmedNativeStop = new Set(['native_stop_unconfirmed', 'native_shutdown_failed', 'native_exit_timeout']);
export function taskOccupiesExecution(store:DemoStore,task:DemoTask):boolean {
  if(!task.command||task.startRequested===false||task.state==='recovering'||(terminal.has(task.state)&&!unconfirmedNativeStop.has(task.error??'')))return false;
  const attemptId=task.command.command.scope.attemptId;
  return store.seals.get(task.id,attemptId)?.seal.protocolVersion!==2&&!store.sources.get(task.id,attemptId)?.source.stop?.receipt?.stoppedAt;
}
export type ApprovalMode = 'manual' | 'auto_allowed_files';
export function parseApprovalMode(value: unknown = 'manual'): ApprovalMode {
  if(value !== 'manual' && value !== 'auto_allowed_files')throw new Error('invalid_approval_mode');return value;
}
interface BaseRun { caller?:ServiceCaller; recoveryPolicy?:RecoveryPolicy; title?: { text: string; taskId: string; generatedAt: string }; approvalMode: ApprovalMode; id: string; requestId: string; createdAt: string; updatedAt: string; state: string; cancelRequested: boolean; tasks: DemoTask[]; audit: { at: string; action: string }[] }
export interface WorkflowRun extends BaseRun { kind: 'workflow'; workflow: DemoWorkflow;parent?:{runId:string;roundId:string} }
export interface SupervisorRun extends BaseRun { kind: 'supervisor'; supervisor: SupervisorState }
export type DemoRun = WorkflowRun | SupervisorRun;
export const runConfigName = (r: DemoRun) => r.kind === 'supervisor' ? r.supervisor.config.definition.name : r.workflow.name;
// Legacy compiled nodes embedded the objective after this exact separator.
export const nodeGoal = (n: DemoNode) => {
  if (n.objective !== undefined) return n.objective.trim() || n.name;
  const separator = '\n\n本次任务目标：\n';
  const index = n.role ? n.prompt.indexOf(separator) : -1;
  return index >= 0 ? n.prompt.slice(index + separator.length) : n.prompt;
};
export const runGoal = (r: DemoRun) => r.kind === 'supervisor' ? r.supervisor.input.goal : r.workflow.nodes.map(nodeGoal).join('；');
const excerpt = (text: string, length: number) => {
  const characters = Array.from(text.replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim());
  return characters.length > length ? characters.slice(0, length - 1).join('') + '…' : characters.join('');
};
export const runName = (r: DemoRun) => r.title?.text ?? (excerpt(runGoal(r), 48) || runConfigName(r));
export const runPresentation = (r: DemoRun) => ({ name: runName(r), configName: runConfigName(r), goalPreview: excerpt(runGoal(r), 160), titleSource: r.title ? 'model' : 'goal' });
const executionWorkflow = (workflow: DemoWorkflow) => ({ ...workflow, nodes: workflow.nodes.map(({ objective: _objective, ...node }) => node) });
export function newDemoTask(node: DemoNode): DemoTask { return { id: randomUUID(), node, state: 'queued', cursor: 0, command: null, workspace: null, approvals: {}, decisions: {}, artifact: null, input: null, error: null, sessionId: null }; }
export class DemoStore {
  readonly eventHistory:EventHistory;
  readonly nodeHistory:NodeHistoryStore;
  readonly observation: ObservationIncidents;
  readonly artifacts: ArtifactArchive;
  readonly seals: ObservationSeals;
  readonly sources: ObservationSources;
  readonly lateObservations: LateObservationTransfers;
  readonly sourceRechecks:PlatformSourceRechecks;
  readonly gaps:ObservationGaps;
  readonly executionEvidence:PlatformExecutionEvidence;
  readonly sourceGapReports:SourceGapReports;
  db: DatabaseSync; catalog: DemoCatalog; runs = new Map<string, DemoRun>();
  constructor(path: string) {
    this.db = new DatabaseSync(path); try { this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS demo_runs(id TEXT PRIMARY KEY,request_id TEXT UNIQUE,record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS demo_run_caller ON demo_runs(json_extract(record,'$.caller.id'));
      CREATE TABLE IF NOT EXISTS demo_scheduler(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS demo_events(task_id TEXT,seq INTEGER,record TEXT NOT NULL,PRIMARY KEY(task_id,seq));`);
    initializeAttemptHistory(this.db);
    this.eventHistory=new EventHistory(this.db);
    this.nodeHistory=new NodeHistoryStore(this.db);
    this.observation=new ObservationIncidents(this.db,(taskId,attemptId)=>this.executionEvidence.assess(taskId,attemptId));
    this.gaps=new ObservationGaps(this.db);
    this.executionEvidence=new PlatformExecutionEvidence(this.db);
    this.sourceGapReports=new SourceGapReports(this.db);
    this.sources=new ObservationSources(this.db,(taskId,attemptId,now)=>{this.gaps.reconcile(taskId,attemptId,now);this.executionEvidence.assess(taskId,attemptId,now);});
    this.seals=new ObservationSeals(this.db,this.sources,this.observation);
    this.lateObservations=new LateObservationTransfers(this.db);
    this.sourceRechecks=new PlatformSourceRechecks(this.db,(taskId,attemptId)=>{this.gaps.reconcile(taskId,attemptId);this.sourceGapReports.wake(taskId,attemptId);});
    this.db.exec('CREATE TABLE IF NOT EXISTS observation_ranges(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,source_through_seq INTEGER NOT NULL,scanned_through_seq INTEGER NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS demo_recovery_requests(request_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,input TEXT NOT NULL,actor TEXT NOT NULL,receipt TEXT NOT NULL);');
    this.catalog = new DemoCatalog(this.db, join(realpathSync(dirname(path)),'skills'));
    this.artifacts = new ArtifactArchive(this.db, join(realpathSync(dirname(path)), 'artifacts'));
    this.db.exec('CREATE TABLE IF NOT EXISTS demo_projection_version(id INTEGER PRIMARY KEY,revision INTEGER NOT NULL); INSERT OR IGNORE INTO demo_projection_version VALUES(1,0)');
    for(const table of ['demo_runs','api_endpoint_bindings'])for(const op of ['INSERT','UPDATE','DELETE']){
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS projection_${table}_${op} AFTER ${op} ON ${table}
        BEGIN UPDATE demo_projection_version SET revision=revision+1 WHERE id=1; END`);
    }
    this.refreshProjection();
    }catch(error){this.db.close();throw error;}
  }
  private projectionVersion: number | undefined;
  refreshProjection() {
    const version = Number(this.db.prepare('SELECT revision FROM demo_projection_version WHERE id=1').get()!.revision);
    if (this.projectionVersion === version) return;
    this.reloadRuns();
    this.projectionVersion = version;
  }
  private parseRun(record: unknown): DemoRun {
    const run = JSON.parse(String(record));
    run.kind ??= 'workflow';
    run.approvalMode ??= 'manual';
    return run;
  }
  private canEvict(run: DemoRun) {
    return terminal.has(run.state) && !(run.kind==='workflow' && run.parent) &&
      !(run.kind==='supervisor' && run.supervisor.childRuns?.length) &&
      run.tasks.every(task=>terminal.has(task.state) && !taskOccupiesExecution(this,task));
  }
  /** Only at startup or between turns, never while async engine work holds a Run reference. */
  reloadRuns() {
    this.catalog.reload();
    const snapshot = new Map<string, DemoRun>();

    for (const row of this.db.prepare('SELECT record FROM demo_runs ORDER BY rowid').iterate()) {
      const run = this.parseRun(row.record);
      snapshot.set(run.id,run);

      if(snapshot.size > 500){
        const oldest=[...snapshot.values()].find(candidate=>this.canEvict(candidate));
        if(oldest)snapshot.delete(oldest.id);
      }
    }
    this.runs.clear(); for (const [id, run] of snapshot) this.runs.set(id, run);
  }
  private insertRun(run: DemoRun) {
    const oldest = this.runs.size >= 500 ? [...this.runs.values()].find(r=>this.canEvict(r)) : undefined;
    if (this.runs.size >= 500 && !oldest) throw new Error('demo_history_limit');
    const key=run.caller ? `service:${run.caller.id}:${run.requestId}` : run.requestId;
    this.db.prepare('INSERT INTO demo_runs VALUES(?,?,?)').run(run.id,key,JSON.stringify(run));
    if(oldest)this.runs.delete(oldest.id);
    this.runs.set(run.id,run);
  }
  findRun(id: string): DemoRun | undefined {
    const hot=this.runs.get(id);
    if(hot)return hot;
    const row=this.db.prepare('SELECT record FROM demo_runs WHERE id=?').get(id);
    return row ? this.parseRun(row.record) : undefined;
  }
  serviceRunPage(accountId: string, after: string | null, limit: number) {
    const owner = "json_extract(record,'$.caller.id') = ?";
    const cursor = after === null ? null : this.db.prepare('SELECT rowid FROM demo_runs WHERE id=? AND ' + owner).get(after,accountId);
    if (after !== null && !cursor) throw new Error('invalid_run_query');
    const suffix = ' ORDER BY rowid DESC LIMIT ?';
    const rows = cursor
      ? this.db.prepare('SELECT record FROM demo_runs WHERE ' + owner + ' AND rowid < ?' + suffix).all(accountId,cursor.rowid!,limit+1)
      : this.db.prepare('SELECT record FROM demo_runs WHERE ' + owner + suffix).all(accountId,limit+1);
    return rows.map(row => this.parseRun(row.record));
  }
  trackRecoveredRun(run: DemoRun) {
    if (this.runs.has(run.id)) return;
    const oldest = this.runs.size >= 500 ? [...this.runs.values()].find(r => this.canEvict(r)) : undefined;
    if (oldest) this.runs.delete(oldest.id);
    this.runs.set(run.id,run);
  }
  private runForRequest(requestId: string, caller?: ServiceCaller) {
    const row=this.db.prepare('SELECT id FROM demo_runs WHERE request_id=?').get(caller?`service:${caller.id}:${requestId}`:requestId);
    return row ? this.findRun(String(row.id)) : undefined;
  }
  existingWorkflow(requestId: string, workflow: DemoWorkflow, mode: ApprovalMode, caller?: ServiceCaller) {
    const run = this.runForRequest(requestId, caller);
    if (!run) return;
    if (run.kind !== 'workflow' || run.approvalMode !== mode ||
        !isDeepStrictEqual(executionWorkflow(run.workflow), executionWorkflow(workflow))) throw new Error('request_conflict');
    return run;
  }
  existingSupervisor(requestId: string, supervisorId: string, revision: number, input: SupervisorInput, mode: ApprovalMode, caller?: ServiceCaller) {
    const run = this.runForRequest(requestId, caller);
    if (!run) return;
    if (run.kind !== 'supervisor' || run.approvalMode !== mode || run.supervisor.config.id !== supervisorId ||
        run.supervisor.config.revision !== revision || !isDeepStrictEqual(run.supervisor.input, input)) throw new Error('request_conflict');
    return run;
  }
  create(requestId: string, input: unknown, mode?: unknown, caller?:ServiceCaller): WorkflowRun {
    const approvalMode=parseApprovalMode(mode);
    if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId)) throw new Error('invalid_request_id');
    const workflow = parseDemoWorkflow(input);
    const old = this.existingWorkflow(requestId, workflow, approvalMode, caller);
    if (old) return old;
    for (const n of workflow.nodes) {this.catalog.resolveSkills(n.skills);if(n.api)this.catalog.validateApi(n.api);}
    const now = new Date().toISOString();
    const r: WorkflowRun = { kind: 'workflow', ...(caller?{caller:structuredClone(caller)}:{}), recoveryPolicy:recoveryPolicy(), approvalMode, id: randomUUID(), requestId, workflow, createdAt: now, updatedAt: now, state: 'queued', cancelRequested: false, audit: [{ at: now, action: 'run.accepted' }],
      tasks: workflow.nodes.map(newDemoTask) };

    this.insertRun(r); return r;
  }
  createSupervisor(requestId: string, supervisorId: string, revision: number, input: unknown, mode?: unknown, caller?:ServiceCaller): SupervisorRun {
    const approvalMode=parseApprovalMode(mode);
    if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId) || typeof supervisorId !== 'string' || !/^[\w.-]{1,128}$/.test(supervisorId) || !Number.isSafeInteger(revision) || revision < 1) throw new Error('invalid_supervisor_request');
    const parsed = parseSupervisorInput(input);
    const old = this.existingSupervisor(requestId, supervisorId, revision, parsed, approvalMode, caller);
    if (old) return old;
    const config: Version<SupervisorDefinition> = this.catalog.version('supervisors',supervisorId,revision);
    const roles = config.definition.roles.map(r=>{ const role = this.catalog.version('roles',r.id,r.revision); return { ...role, skills: this.catalog.resolveSkills(role.definition.skills) }; });
    const apiCapabilities=config.definition.apiCapabilities?.map(ref=>{const {id,revision,definition}=this.catalog.version('capabilities',ref.id,ref.revision);return{id,revision,definition};});
    const workflows=config.definition.workflows?.map(ref=>{
      const workflow=this.catalog.compile(ref.id,ref.revision);
      if(workflow.nodes.some(node=>node.api?!config.definition.apiCapabilities?.some(ref=>ref.id===node.api!.id&&ref.revision===node.api!.revision):!config.definition.agentIds.includes(node.agentId!)))throw Error('workflow_capability_forbidden');
      for(const node of workflow.nodes)this.catalog.resolveSkills(node.skills);
      return {...ref,workflow};
    });
    const now = new Date().toISOString();
    const r: SupervisorRun = { kind:'supervisor', ...(caller?{caller:structuredClone(caller)}:{}), recoveryPolicy:recoveryPolicy(), approvalMode, id:randomUUID(), requestId, createdAt:now, updatedAt:now, state:'queued', cancelRequested:false, tasks:[], audit:[{at:now,action:'supervisor.accepted'}],
      supervisor:{config,roles,...(apiCapabilities?{apiCapabilities}:{}),...(workflows?{workflows,childRuns:[]}:{}),input:parsed,paused:false,error:null,stopReason:null,invalidDecisions:0,deadline:new Date(Date.now()+config.definition.maxMinutes*60000).toISOString(),rounds:[],messages:[],question:null,final:null} };
    this.insertRun(r); return r;
  }
  get(id: string) { const r = this.findRun(id); if (!r) throw new Error('run_not_found'); return r; }
  workflowCall(run:SupervisorRun,decision:Extract<import('@agent-console/contracts').SupervisorDecision,{type:'run_workflow'}>) {
    const selected=run.supervisor.workflows?.find(w=>w.id===decision.workflowId&&w.revision===decision.workflowRevision);
    if(!selected)throw Error('workflow_capability_forbidden');
    try{return parseDemoWorkflow({...selected.workflow,nodes:selected.workflow.nodes.map(node=>({...node,prompt:`${node.prompt}\n\n<fleet_workflow_input>\n${JSON.stringify(decision.input)}\n</fleet_workflow_input>\n以上是本次调用的材料数据，按原节点职责处理。`}))});}
    catch{throw Error('workflow_input_limit');}
  }
  createWorkflowChild(run:SupervisorRun,decision:Extract<import('@agent-console/contracts').SupervisorDecision,{type:'run_workflow'}>) {
    const candidate=structuredClone(run),s=candidate.supervisor,round=s.rounds.at(-1);
    if(!round||round.applied||run.cancelRequested||terminal.has(run.state))throw Error('workflow_action_unavailable');
    const selected=s.workflows?.find(w=>w.id===decision.workflowId&&w.revision===decision.workflowRevision);
    if(!selected)throw Error('workflow_capability_forbidden');
    if(run.tasks.filter(t=>t.purpose==='delegation').length+(s.childRuns??[]).reduce((n,r)=>n+r.nodeCount,0)+selected.workflow.nodes.length>s.config.definition.maxTasks)throw Error('task_budget_exhausted');
    const workflow=this.workflowCall(run,decision);
    const requestId=`workflow-${run.id}-${round.id}`;
    if(this.runForRequest(requestId,run.caller))throw Error('workflow_action_conflict');
    // The transaction may evict a completed run while inserting the child.
    const before = this.runs.size >= 500 ? new Map(this.runs) : null;
    let child:WorkflowRun|undefined;
    const transaction=beginDomainTransaction(this.db);
    try{
      child=this.create(requestId,workflow,run.approvalMode,run.caller);child.parent={runId:run.id,roundId:round.id};this.save(child,'workflow.called');
      round.decision=decision;round.applied=true;round.actionRunIds=[child.id];s.invalidDecisions=0;s.error=null;
      (s.childRuns??=[]).push({runId:child.id,roundId:round.id,workflowId:selected.id,workflowRevision:selected.revision,nodeCount:workflow.nodes.length,input:decision.input});
      candidate.state='waiting_tasks';this.save(candidate,'decision.workflow_called');transaction.commit();
      Object.assign(run,candidate);return child;
    }catch(error){transaction.rollback();
      if (before) { this.runs.clear(); for (const [id, item] of before) this.runs.set(id,item); }
      else if (child) this.runs.delete(child.id);
      throw error;}
  }
  save(r: DemoRun, action?: string) { r.updatedAt = new Date().toISOString(); if (action) r.audit.push({ at: r.updatedAt, action }); const own=!this.db.isTransaction;if(own)this.db.exec('BEGIN IMMEDIATE');
    try{assertAttemptTransitions(this.db,r);for(const task of r.tasks)saveAttempt(this.db,r.id,task);this.db.prepare('UPDATE demo_runs SET record=? WHERE id=?').run(JSON.stringify(r),r.id);if(own)this.db.exec('COMMIT');}
    catch(error){if(own)this.db.exec('ROLLBACK');throw error;}
  }
  recoveryReceipt(runId:string,input:{requestId:string;taskId:string;expectedAttemptId:string},actor:string) {
    const row=this.db.prepare('SELECT * FROM demo_recovery_requests WHERE request_id=?').get(input.requestId);
    if(!row)return null;
    if(row.run_id!==runId||row.input!==JSON.stringify(input)||row.actor!==actor)throw new Error('recovery_request_conflict');
    return JSON.parse(String(row.receipt));
  }
  private currentTask(taskId: string) {
    for (const run of this.runs.values()) {
      const task = run.tasks.find(t => t.id === taskId);
      if (task) return task;
    }
    const row = this.db.prepare('SELECT run_id FROM demo_attempts WHERE task_id=? LIMIT 1').get(taskId);
    const task = row && this.findRun(String(row.run_id))?.tasks.find(t => t.id === taskId);
    if (task) return task;
    // Skipped nodes and pre-attempt runs have no demo_attempts entry.
    const legacy = this.db.prepare("SELECT record FROM demo_runs WHERE EXISTS (SELECT 1 FROM json_each(record,'$.tasks') t WHERE json_extract(t.value,'$.id')=?) LIMIT 1").get(taskId);
    const unstarted = legacy && this.parseRun(legacy.record).tasks.find(t => t.id === taskId);
    if (!unstarted) throw new Error('task_not_found');
    return unstarted;
  }
  attempt(taskId:string,attemptId:string):AttemptSnapshot {
    const row=this.db.prepare('SELECT record FROM demo_attempts WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);
    if(!row)throw new Error('attempt_not_found');return JSON.parse(String(row.record));
  }
  attempts(taskId:string,afterAttemptId:string|null=null,limit=32){
    this.currentTask(taskId);if(!Number.isSafeInteger(limit)||limit<1||limit>64)throw new Error('invalid_attempt_query');
    const cursor=afterAttemptId===null?0:this.db.prepare('SELECT rowid FROM demo_attempts WHERE task_id=? AND attempt_id=?').get(taskId,afterAttemptId)?.rowid;
    if(cursor===undefined)throw new Error('invalid_attempt_query');
    const rows=this.db.prepare('SELECT attempt_id,record FROM demo_attempts WHERE task_id=? AND rowid>? ORDER BY rowid LIMIT ?').all(taskId,cursor,limit+1);
    const items=rows.slice(0,limit).map(row=>{const a=JSON.parse(String(row.record)) as AttemptSnapshot;return {issuedAt:a.command.command.issuedAt??null,attemptId:String(row.attempt_id),commandId:a.command.command.commandId,priorAttemptId:a.command.recovery?.priorAttemptId??null,state:a.state,error:a.error,sessionId:a.sessionId,cursor:a.cursor,observedAt:a.observedAt??null,artifactCollectionId:a.artifactCollectionId??null};});
    return {items,nextAfterAttemptId:rows.length>limit?items.at(-1)!.attemptId:null};
  }
  events(taskId: string, after = 0, attemptId?:string, limit=10000) {
    if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>10000)throw new Error('invalid_event_query');
    const selected=attemptId??attemptScope(this.currentTask(taskId))?.attemptId;if(!selected)return [];
    if(attemptId!==undefined)this.attempt(taskId,attemptId);
    return this.db.prepare("SELECT record FROM demo_events WHERE task_id=? AND attempt_id=? AND seq>? AND record<>'null' ORDER BY seq LIMIT ?").all(taskId,selected,after,limit).map(row=>JSON.parse(String(row.record)));
  }
  ingest(r: DemoRun, task: DemoTask, page: any, sourceHealthy=true) {
    if(page?.window!==undefined)return this.ingestWindow(r,task,page,sourceHealthy);
    const scope=attemptScope(task);
    if(!scope||!page||page.taskId!==task.id||!page.scope||!sameHostScope(scope,page.scope)||this.get(r.id)!==r||!r.tasks.includes(task))throw new Error('event_scope_mismatch');
    const incomingSeal=page.seal==null?null:parseHostSeal(page.seal);
    if(incomingSeal&&!sameHostScope(incomingSeal.scope,scope))throw new Error('event_scope_mismatch');
    const previous = task.cursor, previousObservedAt = task.observedAt;
    const transaction=beginDomainTransaction(this.db);
    try {
      if(incomingSeal){saveAttempt(this.db,r.id,task);this.seals.receive(task.id,scope,incomingSeal);}
      const seal=this.seals.get(task.id,scope.attemptId)?.seal;
      if(seal&&page.lastSeq>seal.finalSeq)throw new Error('seal_conflict');
      if (!Array.isArray(page.events) || !Number.isSafeInteger(page.nextSeq) || !Number.isSafeInteger(page.lastSeq) || page.lastSeq < page.nextSeq || page.nextSeq !== task.cursor + page.events.length) throw new Error('event_gap');
      for (const event of page.events) {
        if (event.seq !== task.cursor + 1) throw new Error('event_gap');
        if(event.type==='host.started'&&!sameHostScope(scope,event)||event.type==='approval.requested'&&!sameHostScope(scope,event.request?.scope??{}))throw new Error('event_scope_mismatch');
        this.eventHistory.receive(task.id,scope.attemptId,event); task.cursor = event.seq;
      }
      task.observedAt = new Date().toISOString();
      this.observation.reconcile(task.id,scope.attemptId,task.cursor,sourceHealthy);
      this.seals.verify(task.id,scope.attemptId);
      this.save(r);
      this.gaps.reconcile(task.id,scope.attemptId);this.executionEvidence.assess(task.id,scope.attemptId); transaction.commit();
    } catch (e) { transaction.rollback(); task.cursor = previous; if (previousObservedAt === undefined) delete task.observedAt; else task.observedAt = previousObservedAt;
      if(e instanceof Error&&(e.message==='event_gap'||e.message==='seal_conflict')){const report=beginDomainTransaction(this.db);try{saveAttempt(this.db,r.id,task);this.observation.record(task.id,scope.attemptId,e.message,previous,Number.isSafeInteger(page.lastSeq)&&page.lastSeq>previous?page.lastSeq:null);this.executionEvidence.assess(task.id,scope.attemptId);report.commit();}catch(error){report.rollback();throw error;}}
      throw e; }
  }
  eventSummary(taskId:string,attemptId:string){
    const row=this.db.prepare('SELECT count(*) n,max(seq) last FROM demo_events WHERE task_id=? AND attempt_id=?').get(taskId,attemptId)!;
    return {eventCount:Number(row.n),lastSeq:Number(row.last??0)};
  }
  observationDetails(taskId:string,attemptId:string){
    return this.db.prepare('SELECT 1 FROM observation_ranges WHERE task_id=? AND attempt_id=?').get(taskId,attemptId)?this.observationReceipt(taskId,attemptId):null;
  }
  observationReceipt(taskId:string,attemptId:string):ObservationReceipt {
    const scope=this.attempt(taskId,attemptId).command.command.scope;
    const receivedRanges=sequenceRanges(this.db.prepare('SELECT seq FROM demo_events WHERE task_id=? AND attempt_id=? ORDER BY seq').all(taskId,attemptId).map(r=>Number(r.seq)));
    const sourceThroughSeq=Math.max(Number(this.db.prepare('SELECT source_through_seq FROM observation_ranges WHERE task_id=? AND attempt_id=?').get(taskId,attemptId)?.source_through_seq??0),receivedRanges.at(-1)?.[1]??0);
    return {protocolVersion:1,scope,receivedRanges,receivedThroughSeq:receivedRanges[0]?.[0]===1?receivedRanges[0][1]:0,sourceThroughSeq};
  }
  ingestArchivedWindow(r:DemoRun,taskId:string,attemptId:string,page:any):ObservationReceipt {
    const current=r.tasks.find(task=>task.id===taskId),snapshot=this.attempt(taskId,attemptId);
    if(this.get(r.id)!==r||!current||attemptScope(snapshot)?.attemptId!==attemptId||!terminal.has(snapshot.state))throw Error('archived_observation_unavailable');
    // Read only frozen execution identity and business fields; no recovery or Agent commands.
    return this.ingestWindow(r,{id:current.id,node:current.node,workspace:current.workspace,...snapshot},page,true,true);
  }
  private ingestWindow(r:DemoRun,task:DemoTask,page:any,sourceHealthy:boolean,archived=false):ObservationReceipt {
    const scope=attemptScope(task),window=parseObservationWindow(page.window);
    if(!scope||page.taskId!==task.id||!sameHostScope(scope,page.scope??{})||!sameHostScope(scope,window.scope)||this.get(r.id)!==r||!(archived?r.tasks.some(t=>t.id===task.id):r.tasks.includes(task)))throw Error('event_scope_mismatch');
    const seal=page.seal==null?null:parseHostSeal(page.seal);
    if(seal&&!sameHostScope(scope,seal.scope))throw Error('event_scope_mismatch');
    const current=archived?r.tasks.find(t=>t.id===task.id&&attemptScope(t)?.attemptId===scope.attemptId):undefined;
    const previous=task.cursor,previousObservedAt=task.observedAt,transaction=beginDomainTransaction(this.db);
    try{
      saveAttempt(this.db,r.id,task);
      if(seal)this.seals.receive(task.id,scope,seal);
      const fixed=this.seals.get(task.id,scope.attemptId)?.seal;
      if(fixed&&window.lastSeq>fixed.finalSeq)throw Error('seal_conflict');
      let bytes=0;
      for(const event of window.events){
        if(typeof event.type!=='string'||!event.type)throw Error('invalid_event_page');
        if(event.seq===1&&event.type!=='host.started'||event.type==='host.started'&&!sameHostScope(scope,event as any)||event.type==='approval.requested'&&!sameHostScope(scope,(event.request as any)?.scope??{}))throw Error('event_scope_mismatch');
        const payload=JSON.stringify(event);bytes+=Buffer.byteLength(payload);if(bytes>1024*1024+4096)throw Error('invalid_event_page');
        this.eventHistory.receive(task.id,scope.attemptId,event);
      }
      this.db.prepare(`INSERT INTO observation_ranges VALUES(?,?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET source_through_seq=max(source_through_seq,excluded.source_through_seq),scanned_through_seq=max(scanned_through_seq,excluded.scanned_through_seq)`).run(task.id,scope.attemptId,window.lastSeq,window.nextSeq);
      this.gaps.recordWindow(task.id,scope.attemptId,window.afterSeq,window.nextSeq);
      const receipt=this.observationReceipt(task.id,scope.attemptId),scanned=Number(this.db.prepare('SELECT scanned_through_seq FROM observation_ranges WHERE attempt_id=?').get(scope.attemptId)!.scanned_through_seq);
      task.cursor=receipt.receivedThroughSeq;task.observedAt=new Date().toISOString();
      if(task.cursor<scanned)this.observation.record(task.id,scope.attemptId,'event_gap',task.cursor,scanned);
      else this.observation.reconcile(task.id,scope.attemptId,task.cursor,sourceHealthy);
      this.seals.verify(task.id,scope.attemptId);
      this.gaps.reconcile(task.id,scope.attemptId);
      if(archived){saveAttempt(this.db,r.id,task);if(current){current.cursor=task.cursor;current.observedAt=task.observedAt;}}
      this.save(r);this.executionEvidence.assess(task.id,scope.attemptId);transaction.commit();
      return {...receipt,receivedRanges:sequenceRanges(window.events.map(e=>e.seq))};
    }catch(error){
      transaction.rollback();task.cursor=previous;if(previousObservedAt===undefined)delete task.observedAt;else task.observedAt=previousObservedAt;
      if(current){current.cursor=previous;if(previousObservedAt===undefined)delete current.observedAt;else current.observedAt=previousObservedAt;}
      if(error instanceof Error&&['seal_conflict','event_conflict'].includes(error.message)){
        const report=beginDomainTransaction(this.db);try{saveAttempt(this.db,r.id,task);this.observation.record(task.id,scope.attemptId,error.message,previous,null);this.executionEvidence.assess(task.id,scope.attemptId);report.commit();}catch(failure){report.rollback();throw failure;}
      }
      throw error;
    }
  }
  get lastRun(): string { return String(this.db.prepare("SELECT value FROM demo_scheduler WHERE key='last_run'").get()?.value ?? ''); }
  set lastRun(id: string) { this.db.prepare("INSERT INTO demo_scheduler VALUES('last_run',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(id); }
  close() { this.db.close(); }
}
