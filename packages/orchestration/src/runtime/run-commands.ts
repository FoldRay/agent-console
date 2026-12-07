import { RunControlRefusal } from './run-control-refusal.ts';
import { serviceControl } from './service-control.ts';
import { ApprovalValidationError, ArtifactError } from '@agent-console/contracts';
import type { ServiceCaller } from '@agent-console/contracts';
import { ControlRejection } from '../control-inbox.ts';
import type { ControlRequest, JsonValue } from '../control-inbox.ts';
import { terminal } from './demo-store.ts';
import type { DemoStore } from './demo-store.ts';
import type { DemoEngine } from './demo-engine.ts';

export function createWorkflowRun(store: DemoStore, body: any, caller?: ServiceCaller) {
  if (!body) throw Error('invalid_request');
  const fields = Object.keys(body).filter(key=>key!=='approvalMode').sort().join();
  if (fields !== 'requestId,workflow' && fields !== 'requestId,revision,workflowId') throw Error('invalid_request');
  const workflow = fields === 'requestId,workflow' ? body.workflow : store.catalog.compile(body.workflowId,body.revision);
  return store.create(body.requestId,workflow,body.approvalMode,caller);
}
export function createSupervisorRun(store: DemoStore, body: any, caller?: ServiceCaller) {
  if (!body || Object.keys(body).filter(key=>key!=='approvalMode').sort().join() !== 'criteria,goal,materials,requestId,revision,supervisorId') throw Error('invalid_supervisor_request');
  return store.createSupervisor(body.requestId,body.supervisorId,body.revision,{goal:body.goal,materials:body.materials,criteria:body.criteria},body.approvalMode,caller);
}
export function cancelRun(engine: DemoEngine, runId: string) {
  const store=engine.store,run=store.get(runId);
  if (!terminal.has(run.state)) {
    run.cancelRequested=true;
    for (const task of run.tasks) if ((!task.command || task.startRequested === false) && !task.external && !terminal.has(task.state)) { task.state='cancelled'; task.waitReason=null; }
    run.state=run.kind==='supervisor'?'cancelling':run.tasks.every(task=>terminal.has(task.state))?'cancelled':'cancelling';
    store.save(run,'run.cancel_requested');engine.api?.cancel(run);
    if (run.kind==='supervisor') engine.supervisor.settle(run);
  }
  return {accepted:true};
}
export function decideRun(engine: DemoEngine, runId: string, body: any) {
  if (!body || !['allow','deny'].includes(body.decision) || typeof body.taskId !== 'string' || typeof body.interactionId !== 'string'
    || Object.keys(body).some(key=>!['taskId','interactionId','decision','review'].includes(key))) throw Error('invalid_decision');
  engine.decide(runId,body.taskId,body.interactionId,body.decision,'user',body.review);
  return {accepted:true};
}
export function controlSupervisor(engine: DemoEngine, runId: string, body: unknown) {
  const run=engine.store.get(runId);if (run.kind!=='supervisor') throw Error('supervisor_required');
  engine.supervisor.control(run,body);return {accepted:true};
}

const refusals = new Set([
  'invalid_recheck_request','recheck_source_unavailable','recheck_request_conflict','recheck_already_active','attempt_not_found',
  'request_conflict','demo_history_limit','run_not_found','task_not_found','supervisor_required',
  'roles_not_found','workflows_not_found','supervisors_not_found','skills_not_found','capabilities_not_found',
  'invalid_skill_references','invalid_skill_snapshots','skill_context_too_large','invalid_api_capability','invalid_api_node','invalid_api_parameters',
  'skill_archived','skill_version_conflict','api_capability_snapshot_conflict','workflow_capability_forbidden',
  'revision_conflict','invalid_catalog_request','api_endpoint_unavailable','skill_bundle_corrupt',
  'approval_unavailable','approval_manual_required','approval_review_required','approval_review_changed',
  'approval_expired','decision_conflict','graph_cycle','run_closed','message_conflict','message_limit','question_conflict','question_required',
]);
/** Authenticated web control payloads; service caller grants must be resolved separately by the server. */
export function dispatchRunControl(engine: DemoEngine, request: ControlRequest): JsonValue {
  try {
    const service=request.actorId.startsWith('service:')?serviceControl(request):undefined;
    const payload=(service?.payload??request.payload) as any;
    if (!payload || typeof payload!=='object' || Array.isArray(payload)) throw Error('invalid_request');
    if (request.operation==='run.create' || request.operation==='supervisor.create') {
      const run=request.operation==='run.create'?createWorkflowRun(engine.store,payload,service?.caller):createSupervisorRun(engine.store,payload,service?.caller);
      // Avoid storing a second copy of large immutable workflow/task snapshots in the receipt.
      return {id:run.id,state:run.state,kind:run.kind};
    }
    if (!service && request.operation==='catalog.save') {
      if (Object.keys(payload).sort().join()!=='body,kind' || !['roles','workflows','supervisors','capabilities'].includes(payload.kind)) throw Error('invalid_catalog_request');
      return engine.store.catalog.save(payload.kind,payload.body) as unknown as JsonValue;
    }
    if (!service && request.operation==='skill.save') {
      if (Object.keys(payload).sort().join()!=='definition,expectedRevision,id') throw Error('invalid_catalog_request');
      return engine.store.catalog.saveSkill(payload.id,payload.expectedRevision,payload.definition) as unknown as JsonValue;
    }
    if (!service && request.operation==='skill.lifecycle') {
      if (Object.keys(payload).sort().join()!=='archived,expectedRevision,id') throw Error('invalid_request');
      return engine.store.catalog.lifecycle(payload.id,payload.expectedRevision,payload.archived) as unknown as JsonValue;
    }
    if (Object.keys(payload).sort().join() !== (request.operation==='run.cancel'?'runId':'body,runId') || typeof payload.runId !== 'string') throw Error('invalid_request');
    if (service&&engine.store.get(payload.runId).caller?.id!==service.accountId)throw new ControlRejection('run_not_found');
    if (request.operation==='run.recheck') return engine.store.sourceRechecks.request(engine.store,payload.runId,payload.body,request.actorId) as unknown as JsonValue;
    if (request.operation==='run.cancel') return cancelRun(engine,payload.runId);
    if (request.operation==='run.decide') return decideRun(engine,payload.runId,payload.body);
    if (request.operation==='supervisor.control') return controlSupervisor(engine,payload.runId,payload.body);
    throw new ControlRejection('unsupported_run_control');
  } catch (error) {
    if (error instanceof ControlRejection) throw error;
    if (error instanceof RunControlRefusal) throw new ControlRejection(error.message);
    if (error instanceof ApprovalValidationError) throw new ControlRejection('invalid_decision');
    if (error instanceof ArtifactError) throw new ControlRejection('invalid_artifact_contract');
    if (error instanceof Error && (refusals.has(error.message) || /^invalid_(request|request_id|workflow|workflow_node|workflow_source|workflow_reference|node_objective|role_reference|graph|edge|approval_mode|supervisor_request|supervisor_input|supervisor_control|supervisor_message|decision)$/.test(error.message))) throw new ControlRejection(error.message);
    // Storage failures and new/unclassified errors remain pending for diagnosis instead of being lost.
    throw error;
  }
}


/** Device reconciliation stays outside the control transaction; its domain receipt is durable. */
export async function recoverRunControl(engine: DemoEngine, request: ControlRequest, authorize: () => Promise<void>): Promise<JsonValue> {
  const payload=request.payload as any;
  if (request.operation!=='run.recover' || request.actorId.startsWith('service:') || !payload || Object.keys(payload).sort().join()!=='body,runId' || typeof payload.runId!=='string') throw new ControlRejection('invalid_recovery_request');
  try {
    return await engine.requestRecovery(payload.runId,payload.body,request.actorId,authorize) as JsonValue;
  } catch(error) {
    if(error instanceof ControlRejection)throw error;
    if(error instanceof RunControlRefusal)throw new ControlRejection(error.message);
    if(error instanceof Error&&(refusals.has(error.message)||/^recovery_(request_conflict|predecessor_changed|outcome_unconfirmed)$/.test(error.message)||error.message==='invalid_recovery_request'))throw new ControlRejection(error.message);
    throw error;
  }
}
