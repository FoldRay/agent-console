import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { BridgeEvent, LocalBridge } from '@agent-console/adapters';
import { createWorkspaceToolPolicy, createSkillReader, ApprovalStore, ApprovalStoreError, ApprovalConflictError, dispatchApproval, HostJournal, createHostChannel, requireRuntimeReadRoots } from '@agent-console/local-runtime';
import type {RuntimeReadRoot} from '@agent-console/local-runtime';
import { parseSkillReferences, ApprovalValidationError, HostControlError, parseFileApprovalRequest, parseSessionResume } from '@agent-console/contracts';
import type { ApprovalScope, SkillReference, SessionResume } from '@agent-console/contracts';
import { createLocalExecution } from './bridge-factory.ts';
import { optionalToolProfile, effectiveToolProfile } from '@agent-console/contracts';
import type { ToolProfile } from '@agent-console/contracts';

/** Private development launcher configuration, never accepted from a platform task request. */
export interface HostLaunch {
  toolProfile?:ToolProfile;
  runtimeReadRoots?:RuntimeReadRoot[];
  resume?: SessionResume;
  executionDeadline?: string;
  skills?: SkillReference[];
  agentKind?: 'codex' | 'claude';
  controlTransport?: 'stdio' | 'ipc';
  scope: Omit<ApprovalScope, 'interactionId'>;
  cwd: string; stateDirectory: string; allowedFiles: string[]; prompt: string;
  executionTimeoutMs: number; approvalWaitMs: number;
  nativeCommand: { file: string; args: string[] };
}
export function parseHostLaunch(input: unknown): HostLaunch {
  const c = input as HostLaunch;
  if (!c || typeof c !== 'object' || typeof c.cwd !== 'string' || !isAbsolute(c.cwd) ||
    (c.controlTransport !== undefined && c.controlTransport !== 'stdio' && c.controlTransport !== 'ipc') ||
    (c.agentKind !== undefined && c.agentKind !== 'codex' && c.agentKind !== 'claude') ||
    typeof c.stateDirectory !== 'string' || !isAbsolute(c.stateDirectory) || typeof c.prompt !== 'string' || !c.prompt || c.prompt.length > 64000 ||
    !Array.isArray(c.allowedFiles) || c.allowedFiles.some(p => typeof p !== 'string' || !isAbsolute(p)) ||
    !Number.isSafeInteger(c.executionTimeoutMs) || c.executionTimeoutMs < 1000 || c.executionTimeoutMs > 600000 ||
    !Number.isSafeInteger(c.approvalWaitMs) || c.approvalWaitMs < 100 || c.approvalWaitMs > c.executionTimeoutMs ||
    !c.nativeCommand || typeof c.nativeCommand.file !== 'string' || !isAbsolute(c.nativeCommand.file) ||
    !Array.isArray(c.nativeCommand.args) || c.nativeCommand.args.some(a => typeof a !== 'string')) throw new Error('invalid_host_launch');
  parseFileApprovalRequest({ protocolVersion: 1, interactionKind: 'file_write', scope: { ...c.scope, interactionId: 'validation' }, revision: 1, expiresAt: '2099-01-01T00:00:00.000Z' });
  optionalToolProfile(c);
  let runtimeReads:RuntimeReadRoot[]|undefined;
  if(effectiveToolProfile(c.toolProfile)==='workspace_development_v1'){
    runtimeReads=requireRuntimeReadRoots(c.runtimeReadRoots);
  }else if(Object.hasOwn(c,'runtimeReadRoots'))throw new HostControlError('runtime_read_profile_unsupported');
  if (c.skills !== undefined) parseSkillReferences(c.skills);
  if(c.executionDeadline!==undefined&&(typeof c.executionDeadline!=='string'||!Number.isFinite(Date.parse(c.executionDeadline))||new Date(c.executionDeadline).toISOString()!==c.executionDeadline))throw new Error('invalid_execution_deadline');
  if(c.resume!==undefined){parseSessionResume(c.resume);if(c.resume.priorAttemptId===c.scope.attemptId)throw new Error('resume_attempt_reused');}
  return runtimeReads?{...c,runtimeReadRoots:runtimeReads}:c;
}
export async function runExecutionHost(config: HostLaunch): Promise<void> {
  const remaining=()=>Math.min(config.executionTimeoutMs,config.executionDeadline===undefined?config.executionTimeoutMs:Date.parse(config.executionDeadline)-Date.now());
  if(remaining()<=0)throw new Error('execution_deadline');
  config=parseHostLaunch(config);
  const cwd = realpathSync(config.cwd);
  const policy=createWorkspaceToolPolicy(cwd,{...optionalToolProfile(config),allowedFiles:config.allowedFiles});
  const readSkill = createSkillReader(cwd, config.skills ?? [], event => onEvent({ type: 'skill.read', ...event }));
  // Refuse an existing run directory before creating a native process.
  mkdirSync(config.stateDirectory, { mode: 0o700 });
  const journal = new HostJournal(join(config.stateDirectory, 'events.sqlite'), config.scope);
  const store = new ApprovalStore(join(config.stateDirectory, 'approvals.sqlite'),config.scope);
  const deliveries=new Set<Promise<unknown>>();
  function trackDelivery(promise:Promise<unknown>){deliveries.add(promise);void promise.catch(()=>rejectControl(new Error('control_delivery_failed'))).finally(()=>deliveries.delete(promise));}
  const interactions = new Map<string, ApprovalScope>();
  let projectionOpen = true; let ended = false; let stopped = false; let hostEventLimit = false; let normalExitSeq: number | undefined; let failedExitSeq:number|undefined;let stoppedAt:string|undefined;
  const onStdoutError = () => { projectionOpen = false; };
  process.stdout.on('error', onStdoutError);
  function project(event: Record<string, unknown>): void {
    if (projectionOpen && process.stdout.writableLength < 1024 * 1024) process.stdout.write(JSON.stringify(event) + '\n');
    else projectionOpen = false;
  }
  function emit(event: Record<string, unknown>) {
    try { const stored=journal.append(event);project(stored);return stored; }
    catch (error) { if (error instanceof Error && error.message === 'host_event_limit') hostEventLimit = true; throw error; }
  }
  emit({ type: 'host.started', ...config.scope, pid: process.pid, coverage: 'mapped_events_only', sealProtocol: 2, failureSealProtocol: 1,controlEvidenceProtocol:1 });
  if(config.resume)emit({type:'execution.resuming',...config.resume});
  function onEvent(event: BridgeEvent): void {
    if (event.type === 'approval.requested') { store.register(event.request, Date.now()); interactions.set(event.request.scope.interactionId, event.request.scope); }
    if (event.type === 'approval.evidence') {
      for (const row of store.outbox(event.scope).filter(r => r.kind === 'deliver')) {
        const claim = store.inspectClaim(event.scope, row.effectId);
        if (claim) store.settle(event.scope, claim.effectId, claim.claimToken, event.evidence, Date.now());
      }
    }
    if (event.type === 'approval.closed') store.closeInteraction(event.scope, Date.now());
    if (event.type === 'execution.ended') ended = true;
    emit(event);
  }
  let execution: Awaited<ReturnType<typeof createLocalExecution>>;
  try {
    execution = await createLocalExecution(config.agentKind ?? 'codex', config.nativeCommand, config.stateDirectory, config.executionTimeoutMs,
      { ...optionalToolProfile(config),...(config.resume?{resume:config.resume}:{}), scope: config.scope, cwd, approvalWaitMs: config.approvalWaitMs, now: Date.now, newId: randomUUID,
        allowPath:policy.allowWrite,allowReadPath:policy.allowRead,allowCommand:policy.allowCommand,...(readSkill ? { readSkill } : {}), emit: onEvent },config.runtimeReadRoots??[]);
  } catch (error) { store.close(); journal.close(); throw error; }
  const { native, bridge, dispose } = execution;
  let rejectControl!: (error: Error) => void;
  const controlFailure = new Promise<never>((_, reject) => { rejectControl = reject; });
  void controlFailure.catch(() => {});
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const deliveryPort = {
    deliver: async (response: Parameters<LocalBridge['respond']>[0]) => await bridge.respond(response),
    stop: async () => {
      if(stopped)return 'stop_confirmed' as const;
      stopTimer ??= setTimeout(() => rejectControl(new Error('stop_confirmation_timeout')), 5000);
      return await bridge.interrupt();
    },
  };
  function recordApproval(response: unknown) {
    const state = store.respond(response, Date.now());
    trackDelivery(dispatchApproval(store,state.request.scope,deliveryPort,Date.now));
    return state;
  }
  function rejectedResponse(error: unknown): boolean {
    return error instanceof SyntaxError || error instanceof ApprovalValidationError || error instanceof ApprovalConflictError ||
      (error instanceof ApprovalStoreError && error.message === 'approval_not_found');
  }
  const input = config.controlTransport === 'ipc' ? undefined : createInterface({ input: process.stdin });
  input?.on('line', (line) => {
    try {
      if (Buffer.byteLength(line) > 16384) throw new Error('control_limit');
      recordApproval(JSON.parse(line));
    } catch (error) {
      if (!rejectedResponse(error)) { rejectControl(new Error('control_storage_failed')); return; }
      try { emit({ type: 'control.rejected', reason: 'invalid_or_stale_response' }); } catch { rejectControl(new Error('journal_failed')); }
    }
  });
  let controlBytes = 0;
  const boundInput = (chunk: Buffer | string) => {
    for (const byte of Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) {
      if (byte === 10) controlBytes = 0;
      else if (++controlBytes > 16384) { input?.close(); process.stdin.pause(); rejectControl(new Error('control_limit')); break; }
    }
  };
  if (input) process.stdin.on('data', boundInput);
  input?.on('close', () => { try { emit({ type: 'controller.disconnected' }); } catch { rejectControl(new Error('journal_failed')); } });
  const tick = setInterval(() => {
    for (const scope of interactions.values()) {
      try {
        store.expire(scope, Date.now());
        trackDelivery(dispatchApproval(store,scope,deliveryPort,Date.now));
      } catch { rejectControl(new Error('journal_failed')); }
    }
  }, 100);
  const deadline = setTimeout(() => rejectControl(new Error('execution_deadline')), Math.max(1,remaining()));
  let channel: Awaited<ReturnType<typeof createHostChannel>> | undefined;
  let owner: string | undefined;
  try {
    if (config.controlTransport === 'ipc') {
      channel = await createHostChannel(config.stateDirectory, config.scope, (request, connectionId) => {
        switch (request.operation) {
          case 'inspect': return journal.snapshot(true);
          case 'events': return journal.events(request.payload.afterSeq, request.payload.limit);
          case 'events.window': return journal.eventWindow(request.payload.afterSeq, request.payload.limit);
          case 'approval': return store.get({ ...config.scope, interactionId: request.payload.interactionId });
          case 'acquire': {
            const event = journal.acquire(request.payload.expectedGeneration);
            owner = connectionId; project(event); return { generation: journal.generation() };
          }
          case 'cancel': {
            if (owner !== connectionId || request.payload.generation !== journal.generation()) throw new HostControlError('stale_controller');
            const fresh = journal.requestCancellation(request.payload.cancellationId);
            if (fresh && !ended) void deliveryPort.stop().catch(() => rejectControl(new Error('cancel_failed')));
            return { accepted: true, stopped };
          }
          case 'stop.observation': {
            if(owner!==connectionId||request.payload.generation!==journal.generation())throw new HostControlError('stale_controller');
            const result=journal.requestObservationStop(request.payload.stopId);
            if(stopped)journal.confirmObservationStop();
            else if(result.fresh)rejectControl(new Error('observation_failure'));
            return journal.observationStop();
          }
          case 'respond': {
            if (owner !== connectionId || request.payload.generation !== journal.generation()) throw new HostControlError('stale_controller');
            try { return recordApproval(request.payload.response); }
            catch (error) {
              if (rejectedResponse(error)) throw new HostControlError('invalid_or_stale_response');
              rejectControl(new Error('control_storage_failed')); throw new HostControlError('control_failed');
            }
          }
          default: throw new HostControlError('unsupported_operation');
        }
      }, connectionId => {
        if (owner === connectionId) owner = undefined;
        try { emit({ type: 'controller.disconnected' }); } catch { rejectControl(new Error('journal_failed')); }
      });
    }
    await Promise.race([(async () => { if(remaining()<=0)throw new Error('execution_deadline');await bridge.start(config.prompt); await bridge.done; })(), controlFailure]);
    native.endInput();
    let exit: Awaited<ReturnType<typeof native.wait>>;
    try { exit = await native.wait(5000); }
    catch (error) {
      if (!(error instanceof Error) || !['native_exit_timeout', 'native_stop_unconfirmed'].includes(error.message)) throw error;
      emit({ type: 'native.cleanup', reason: error.message, turnEndObserved: ended });
      exit = await native.terminate();
      // Cleanup may stop inherited helpers after the completed parent has exited.
      // A killed/failed parent is still an execution failure, even with a result file.
      if (!ended || exit.code !== 0 || exit.signal !== null || exit.spawnFailed) throw new Error('native_shutdown_failed');
    }
    // A completed turn is not proof that its remaining output parsed successfully.
    // Keep the execution deadline active while the Bridge finishes consuming EOF.
    await Promise.race([bridge.drained, controlFailure]);
    confirmStop();
    normalExitSeq=emit({ type: 'native.exited', ...exit, stderrBytes: native.stderrBytes(), turnEndObserved: ended }).seq;
  } catch (error) {
    let reportFailure:unknown;
    if(!hostEventLimit&&error instanceof Error&&error.message==='native_protocol_or_transport_failure'){try{journal.recordObservationLoss();}catch(failure){reportFailure=failure;}}
    let exit:Awaited<ReturnType<typeof native.terminate>>;
    try{exit=await native.terminate();}
    catch{emit({type:'host.stop_unknown',reason:'native_stop_unconfirmed',turnEndObserved:ended});throw new Error('host_execution_unknown');}
    confirmStop();
    const failed=emit({ type: 'host.failed', reason: native.failureReason() ?? (hostEventLimit ? 'host_event_limit' : error instanceof Error && ['native_sandbox_startup_denied', 'native_shutdown_failed', 'native_exit_timeout', 'native_stop_unconfirmed', 'host_event_limit'].includes(error.message) ? error.message : 'execution_or_observation_failure'), ...exit, stderrBytes: native.stderrBytes(), turnEndObserved: ended });
    if(reportFailure)throw reportFailure;
    failedExitSeq=failed.seq;
    throw new Error('host_execution_failed');
  } finally {
    clearInterval(tick); clearTimeout(deadline); clearTimeout(stopTimer);
    input?.removeAllListeners(); input?.close(); process.stdin.removeListener('data', boundInput); process.stdin.pause();
    try {
      await channel?.close();
      // terminate confirms the execution group; settling the reader prevents any later writes.
      if(stoppedAt!==undefined)try{await bridge.drained;}catch(error){if(!hostEventLimit&&error instanceof Error&&error.message==='native_protocol_or_transport_failure')journal.recordObservationLoss();}
      if(failedExitSeq!==undefined&&stoppedAt!==undefined)journal.sealFailure(failedExitSeq,stoppedAt);
      if(normalExitSeq!==undefined)journal.seal(normalExitSeq);
      if(normalExitSeq!==undefined||failedExitSeq!==undefined){
        let waitTimer:ReturnType<typeof setTimeout>|undefined;
        try{
          await Promise.race([Promise.allSettled([...deliveries]),new Promise((_,reject)=>{waitTimer=setTimeout(()=>reject(new Error('approval_evidence_unsettled')),5000);})]);
          journal.sealEvidence(store.sealEvidence());
        }finally{clearTimeout(waitTimer);}
      }
    } finally { try { dispose(); } finally { store.close(); journal.close(); } }
  }
  function confirmStop():void {
    stopped=true;stoppedAt??=new Date().toISOString();clearTimeout(stopTimer);
    journal.confirmObservationStop();
    for(const scope of interactions.values())for(const row of store.outbox(scope).filter(r=>r.kind==='stop')){
      const claim=store.inspectClaim(scope,row.effectId);
      if(claim)store.settle(scope,claim.effectId,claim.claimToken,'stop_confirmed',Date.now());
    }
  }
}
// This file is an internal executable entry, not a user-facing per-task CLI.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runExecutionHost(parseHostLaunch(JSON.parse(readFileSync(process.argv[2] === '--launch-stdin' ? 0 : process.argv[2]!, 'utf8')))); }
  catch { process.stderr.write('Fleet execution host failed; inspect its local records.\n'); process.exitCode = 1; }
}
