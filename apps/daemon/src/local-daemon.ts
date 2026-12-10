import {collectExecutionEvidence} from './evidence-collector.ts';
import {recheckSource} from './source-rechecker.ts';
import { assertServiceDataCompatible } from '@agent-console/local-runtime/service-compatibility';
import {collectSourceWindows} from './source-collector.ts';
import {inspectClaudeEnvironment} from '@agent-console/local-runtime';
import {probeRegisteredClaudeSandbox} from './claude-sandbox-probe.ts';
import {probeRegisteredCodexSandbox} from './codex-sandbox-probe.ts';
import { RemoteExecution } from './remote-execution.ts';
import { startTerminalLink } from './terminal-link.ts';
import { ExecutionLink } from './execution-link.ts';
import { ExecutionPublication } from './execution-publication.ts';
import { ExecutionGrantError, ArtifactStaging } from '@agent-console/local-runtime';
import { ArtifactError, parseArtifactOutputs } from '@agent-console/contracts';
import { LocalSkillSources, publishSkillDirectory, skillVersionDirectory } from '@agent-console/local-runtime';
import { ObservationError } from '@agent-console/local-runtime';
import { SessionObservation, type LocalConversationAccess } from './session-observation.ts';
import { PlatformPairing, PlatformPairingError } from './platform-pairing.ts';
import { randomUUID } from 'node:crypto';
import { describeAgentProbe } from '@agent-console/adapters';
import { mkdirSync, realpathSync } from 'node:fs';
import { join, isAbsolute, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { HostControlError, parseHostScope, sameHostScope } from '@agent-console/contracts';
import type { DaemonControlRequest, HostScope } from '@agent-console/contracts';
import { ServiceState, acquireDaemonLock, createDaemonChannel, GitWorkspaceManager, LocalAgentManager, AgentRegistrationError, WorkspaceError, DaemonStore, DaemonStoreError, HostJournal, cleanupHostScratch } from '@agent-console/local-runtime';
import type { HostRegistration, RegisteredHost } from '@agent-console/local-runtime';
import { readApprovalSnapshot } from '@agent-console/local-runtime';
import { reconnectHost } from './host-controller.ts';
import { parseResolvedLocalStart, dispatchLocalStart, acceptWorkspaceStart, acceptRegisteredStart } from './local-start.ts';
import type { ResolvedLocalStart } from './local-start.ts';
export interface LocalDaemonConfig { dataDirectory: string; hosts: HostRegistration[]; pollIntervalMs: number; starts?: ResolvedLocalStart[] }
export function parseLocalDaemonConfig(value: unknown): LocalDaemonConfig {
  const c = value as LocalDaemonConfig;
  if (!c || typeof c !== 'object' || Object.keys(c).some(k => !['dataDirectory', 'hosts', 'pollIntervalMs', 'starts'].includes(k)) ||
    typeof c.dataDirectory !== 'string' || !isAbsolute(c.dataDirectory) || !Array.isArray(c.hosts) || c.hosts.length > 64 ||
    !Number.isSafeInteger(c.pollIntervalMs) || c.pollIntervalMs < 100 || c.pollIntervalMs > 5000) throw new Error('invalid_daemon_config');
  const hosts = c.hosts.map(h => {
    if (!h || typeof h !== 'object' || Object.keys(h).some(k => !['scope', 'stateDirectory'].includes(k)) || typeof h.stateDirectory !== 'string' || !isAbsolute(h.stateDirectory)) throw new Error('invalid_daemon_config');
    return { scope: parseHostScope(h.scope), stateDirectory: resolve(h.stateDirectory) };
  });
  if (c.starts !== undefined && (!Array.isArray(c.starts) || c.starts.length > 64)) throw new Error('invalid_daemon_config');
  return { dataDirectory: resolve(c.dataDirectory), hosts, pollIntervalMs: c.pollIntervalMs, starts: (c.starts ?? []).map(parseResolvedLocalStart) };
}
type Client = Awaited<ReturnType<typeof reconnectHost>>;
const repairable = new Set(['observation_gap','event_gap']);
const permanent = new Set(['scope_mismatch', 'invalid_host_descriptor', 'invalid_cursor', 'generation_conflict',
  'seal_conflict', 'observation_loss_conflict', 'observation_stop_conflict', 'journal_upgrade_required', 'event_conflict', 'event_scope_mismatch', 'invalid_event_page', 'invalid_event_window', 'event_limit']);
const reason = (error: unknown) => error instanceof Error && (permanent.has(error.message)||repairable.has(error.message)) ? error.message : 'host_unavailable';

/** Local execution supervision and separately authorized terminal connections. */
export async function runLocalDaemon(config: LocalDaemonConfig, signal: AbortSignal, onReady: (local:{conversationReader:(access:LocalConversationAccess)=>import('@agent-console/contracts').LocalConversationReader}) => void = () => {}): Promise<void> {
  mkdirSync(config.dataDirectory, { recursive: true, mode: 0o700 });
  const directory = realpathSync(config.dataDirectory); const unlock = acquireDaemonLock(directory);
  let lifecycle: ServiceState | undefined; const instanceId = randomUUID(); let drainedRevision: number | undefined; let reconciled = false;
  let store: DaemonStore | undefined; const clients = new Map<string, { client: Client; generation: number }>(); const suspended = new Set<string>();
  let workspaces: GitWorkspaceManager; let agents: LocalAgentManager;
  let channel: Awaited<ReturnType<typeof createDaemonChannel>> | undefined;
  let observations: SessionObservation | undefined;
  let platform: PlatformPairing | undefined;
  let executionPublication: ExecutionPublication | undefined;
  let terminalLink:ReturnType<typeof startTerminalLink>|undefined;
  let executionLink:ExecutionLink|undefined;
  const hostOperations = new Map<string, Promise<void>>();
  function removalPublication(id: string) {
    const status = executionLink?.status();
    const state = status?.state === 'unpaired' ? 'unpaired' : !executionPublication?.wasPublishedHere(id) ? 'not_published' :
      status?.catalogAcknowledged && !status.acknowledgedAgents.some(agent => agent.registrationId === id) ? 'acknowledged' : 'pending_sync';
    return { scope: 'execution_catalog', state };
  }
  const disconnectAll = () => { for (const c of clients.values()) c.client.close(); clients.clear(); };
  signal.addEventListener('abort', disconnectAll);
  try {
    lifecycle = new ServiceState(directory);
    const service = lifecycle.get();
    if (service?.installation === 'uninstalled' || service?.removal === 'registrations') return;
    if (service) assertServiceDataCompatible(directory);
    store = new DaemonStore(join(directory, 'daemon.sqlite'), lifecycle);
    const initial = lifecycle.get(); if (initial) lifecycle.observe(instanceId, initial.revision, 'starting', 0); store.registerAll(config.hosts);
    workspaces = new GitWorkspaceManager(directory, store.workspaces, signal);
    agents = new LocalAgentManager(store.agents, store.workspaces, directory, describeAgentProbe, signal);
    observations = new SessionObservation(directory,store);
    platform = new PlatformPairing(directory);
    executionPublication = new ExecutionPublication(directory,store,platform);
    executionPublication.reconcile();
    for (const host of store.hosts()) if (host.status === 'needs_attention'&&!repairable.has(host.diagnostic??'')) suspended.add(host.scope.hostInstanceId);
    channel = await createDaemonChannel(directory, control);
    observations.start();
    platform.start();
    const executor=new RemoteExecution(executionPublication,store,(command,guard)=>control({protocolVersion:1,id:randomUUID(),daemonInstanceId:instanceId,...command},guard),config.dataDirectory);
    executionLink=new ExecutionLink(platform,executionPublication,executor,()=>{const s=lifecycleState();return {instanceId:s.instanceId,phase:s.phase,active:s.active};});
    executionLink.start();
    terminalLink=startTerminalLink(directory,platform,executionPublication,store);
    onReady({conversationReader:access=>observations!.localConversationReader(access,()=>{
      const current=platform!.credential();
      if(!current || Date.parse(current.device.expiresAt)<=Date.now())return null;
      const {id:deviceId,teamId,ownerSubject}=current.device;
      return {origin:current.origin,deviceId,teamId,ownerSubject};
    })}); let acceptConfiguredStarts = true; let nextExecutionReconcileAt=0;
    while (!signal.aborted) {
      if(Date.now()>=nextExecutionReconcileAt){executionPublication.reconcile();nextExecutionReconcileAt=Date.now()+1000;}
      for (const host of store.hosts()) {
        if (signal.aborted) break;
        if (store.history.get(host.scope.hostInstanceId) || suspended.has(host.scope.hostInstanceId) || host.status === 'exit_recorded' || store.isUnclaimed(host.scope.hostInstanceId)) continue;
        await serial(host.scope.hostInstanceId, () => reconcile(host));
      }
      for(const request of store.sourceRechecks.due()){
        if(signal.aborted)break;
        const host=store.hosts().find(h=>h.scope.hostInstanceId===request.scope.hostInstanceId);
        if(!host){store.sourceRechecks.failedRead(request.requestId,true);continue;}
        await serial(host.scope.hostInstanceId,async()=>recheckSource(store!,host,request,signal));
      }
      if(!signal.aborted)collectExecutionEvidence(store,signal);
      if(!signal.aborted)store.history.tick(config.dataDirectory);
      if (!signal.aborted) {
        store.reconcileStarts(Date.now());
        store.reconcileTaskCancellations();
        store.agents.reconcileRemovals(id => store!.executionStopped(id));
        if (acceptConfiguredStarts) {
          for (const start of config.starts ?? []) store.acceptStart(start.command, start.launch, Date.now());
          acceptConfiguredStarts = false;
        }
        await dispatchLocalStart(store, undefined, Date.now, async commandId => {
          const taskId = store!.workspaces.taskForStart(commandId);
          if (taskId !== undefined) { await workspaces.verify(taskId); store!.workspaces.requireEnabledTask(taskId); }
          await agents.verifyStart(commandId);
          const binding=store!.agents.start(commandId);
          if(binding?.request.recovery){
            store!.verifyRecovery(binding.request,Date.now(),true);
            const staging=new ArtifactStaging(join(realpathSync(config.dataDirectory),'artifact-staging'));
            const manifest=staging.get(binding.request.taskId,binding.request.recovery.priorAttemptId);
            if(!manifest||manifest.issues.some(issue=>issue.code!=='missing'))throw new HostControlError('recovery_outputs_not_preserved');
            for(const file of manifest.files)staging.read(manifest,file.candidateId);
          }
          if (taskId !== undefined) store!.workspaces.requireEnabledTask(taskId);
          executionPublication!.verifyStart(commandId);
          if (signal.aborted) throw new WorkspaceError('daemon_stopping');
        });
      }
      reconciled = true;
      const snapshot = lifecycleSnapshot();
      if (snapshot.revision !== null) lifecycle.observe(instanceId, snapshot.revision, snapshot.phase, snapshot.active);
      if (snapshot.desired === 'stopped' && snapshot.active === 0) { drainedRevision = snapshot.revision ?? undefined; break; }
      try { await pause(config.pollIntervalMs, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  } finally {
    disconnectAll();
    try { await channel?.close(); }
    finally {
      terminalLink?.close();
      await executionLink?.close();
      await observations?.close();
      executionPublication?.close();
      await platform?.close();
      signal.removeEventListener('abort', disconnectAll);
      try {
        store?.close();
        if (drainedRevision !== undefined) lifecycle?.observe(instanceId, drainedRevision, 'stopped', 0);
      } finally { lifecycle?.close(); unlock(); }
    }
  }

  function lifecycleState() {
    const current = lifecycle!.get(); const activeHosts = store!.hosts().filter(h => !store!.executionStopped(h.scope.hostInstanceId));
    const desired = current?.desired ?? 'running';
    const blocked = activeHosts.some(h => h.status === 'needs_attention' || h.status === 'execution_unknown');
    const phase = !reconciled ? 'starting' : desired === 'running' ? 'running' : blocked ? 'blocked' : 'draining';
    return { desired, revision: current?.revision ?? null, requestId: current?.requestId ?? null, phase, active: activeHosts.length,
      instanceId, stateSource: 'daemon', observedAt: new Date().toISOString(), platformConnection: 'not_checked' } as const;
  }
  function lifecycleSnapshot() { return { ...lifecycleState(), observation: null, execution: executionLink?.status()??null }; }
  function serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const task = (hostOperations.get(id) ?? Promise.resolve()).then(work);
    const tail = task.then(() => {}, () => {}); hostOperations.set(id, tail);
    void tail.then(() => { if (hostOperations.get(id) === tail) hostOperations.delete(id); });
    return task;
  }
  function registered(scope: HostScope): RegisteredHost {
    const host = store!.hosts().find(h => h.scope.hostInstanceId === scope.hostInstanceId);
    if (!host) throw new HostControlError('unknown_host');
    if (!sameHostScope(host.scope, scope)) throw new HostControlError('scope_mismatch');
    return host;
  }
  async function control(request: DaemonControlRequest, guard?:()=>void): Promise<unknown> {
    if (signal.aborted) throw new HostControlError('daemon_stopping');
    guard?.();
    try {
      switch (request.operation) {
        case 'execution.authorize': return executionPublication!.authorize(request.payload);
        case 'execution.revoke': return executionPublication!.revoke(request.payload.registrationId,request.payload.expectedRevision);
        case 'execution.list': return executionPublication!.list();
        case 'terminal.authorize': return executionPublication!.authorizeTerminal(request.payload);
        case 'terminal.revoke': return executionPublication!.revokeTerminal(request.payload.registrationId,request.payload.expectedRevision);
        case 'terminal.list': return {grants:executionPublication!.listPersonal(),transport:terminalLink!.status(),personalEntryPolicy:'registered_command'};
        case 'platform.pair': return await platform!.begin(request.payload);
        case 'platform.confirm': return await platform!.confirm(request.payload);
        case 'platform.inspect': return await platform!.inspect();
        case 'platform.status': return {...platform!.status(),observation:null,execution:executionLink?.status()??null};
        case 'platform.forget': {const result=await platform!.forget();executionPublication!.reconcile();return result;}
        case 'observation.hook': return observations!.hook(request.payload.registrationId,request.payload.expectedRevision,request.payload.event);
        case 'observation.enable': return observations!.enable(request.payload);
        case 'observation.disable': return observations!.disable(request.payload.registrationId);
        case 'observation.inspect': return observations!.inspect(request.payload.registrationId,request.payload.afterSessionId,request.payload.limit);
        case 'observation.list': return observations!.list();
        case 'daemon.lifecycle': return lifecycleSnapshot();
        case 'submit': {
          let start: ResolvedLocalStart;
          try { start = parseResolvedLocalStart(request.payload); }
          catch { throw new HostControlError('invalid_resolved_start'); }
          return store!.acceptStart(start.command, start.launch, Date.now());
        }
        case 'skills.register': {
          const grant=store!.workspaces.grant(request.payload.workspaceId); if (!grant?.enabled) throw new HostControlError('workspace_disabled');
          return new LocalSkillSources(directory).register(request.payload.sourceId,request.payload.workspaceId,request.payload.directory);
        }
        case 'skills.disable': return new LocalSkillSources(directory).disable(request.payload.sourceId);
        case 'skills.list': case 'skills.read': {
          const grant=store!.workspaces.grant(request.payload.workspaceId); if (!grant?.enabled) throw new HostControlError('workspace_disabled');
          const sources=new LocalSkillSources(directory);
          return request.operation==='skills.list' ? sources.list(request.payload.workspaceId) : sources.read(request.payload.workspaceId,request.payload.sourceId);
        }
        case 'skills.stage': {
          const {taskId,skillId,revision,files}=request.payload;
          await workspaces.verify(taskId);
          guard?.();
          // No awaits between the start check and publication: another IPC start cannot interleave.
          const task=store!.workspaces.requireEnabledTask(taskId);
          if(store!.inspectTask(taskId).start) throw new HostControlError('skill_task_started');
          const destination=skillVersionDirectory(join(task.directory,'.fleet-skills'),skillId,revision);
          const manifest=publishSkillDirectory(destination,files);
          return {id:skillId,revision,directory:destination,manifest,deliveredAt:new Date().toISOString()};
        }
        case 'workspace.register': return await workspaces.register(request.payload.workspaceId, request.payload.repository,request.payload.kind);
        case 'workspace.get': return store!.workspaces.grant(request.payload.workspaceId);
        case 'workspace.list': return store!.workspaces.enabledWorkspaces();
        case 'workspace.disable': {const result=store!.workspaces.disable(request.payload.workspaceId);executionPublication!.reconcile();return result;}
        case 'workspace.prepare': return await workspaces.prepare(request.payload.workspaceId, request.payload.taskId, request.payload.sourceRef);
        case 'workspace.task': return store!.workspaces.task(request.payload.taskId);
        case 'task.cancel': {
          const cancellation = store!.requestTaskCancellation(request.payload.taskId, request.payload.cancellationId);
          return { accepted: true, stopped: cancellation.status === 'stopped', cancellation };
        }
        case 'task.inspect': return store!.inspectTask(request.payload.taskId);
        case 'task.history.release': {
          guard?.();return store!.releaseHistory(request.payload.taskId,request.payload.attemptId,request.payload.receipt,config.dataDirectory);
        }
        case 'artifacts.release': {
          const {taskId,attemptId,manifest}=request.payload;
          const authorize=()=>{guard?.();store!.assertArtifactRelease(taskId,attemptId);};
          authorize();
          return new ArtifactStaging(join(realpathSync(config.dataDirectory),'artifact-staging')).release(manifest,authorize);
        }
        case 'artifacts.collect': {
          const { taskId, attemptId } = request.payload, snapshot = store!.inspectTask(taskId,attemptId);
          if (!snapshot.start || !snapshot.host?.executionStopped || snapshot.host.scope.attemptId !== attemptId) throw new HostControlError('artifact_execution_not_stopped');
          const binding = store!.agents.start(snapshot.start.commandId);
          if (!binding || binding.request.taskId !== taskId) throw new HostControlError('artifact_scope_mismatch');
          const declared = parseArtifactOutputs(binding.request.execution.outputs).map(output => output.path).sort();
          if (JSON.stringify(declared) !== JSON.stringify([...binding.request.execution.allowedFiles].sort())) throw new HostControlError('artifact_scope_mismatch');
          const staging = new ArtifactStaging(join(realpathSync(config.dataDirectory), 'artifact-staging'));
          const prior = staging.get(taskId, attemptId);
          if(!prior&&store!.inspectTask(taskId).start?.commandId!==snapshot.start.commandId)throw new HostControlError('artifact_historical_collection_unavailable');
          // Once sealed, collection no longer depends on the mutable worktree.
          const task = prior ? snapshot.task : await workspaces.verifyForArchive(taskId);
          guard?.();
          return staging.collect({ taskId, attemptId, workspace: task.directory, ...(binding.request.execution.outputs ? { outputs: binding.request.execution.outputs } : {}), exit: { attemptId, observation: snapshot.host.status==='exit_recorded'?'exit_recorded':'stop_confirmed' } });
        }
        case 'task.attempts': return store!.taskAttempts(request.payload.taskId,request.payload.afterAttemptId,request.payload.limit);
        case 'task.list': return store!.taskPage(request.payload);
        case 'task.observation.recheck': return store!.requestSourceRecheck(request.payload.taskId,request.payload.attemptId,request.payload.requestId);
        case 'task.evidence':return store!.taskEvidence(request.payload.taskId,request.payload.attemptId,request.payload.kind,request.payload.afterSeq,request.payload.limit);
        case 'task.evidence.ack':return store!.acknowledgeTaskEvidence(request.payload.taskId,request.payload.attemptId,request.payload.receipt);
        case 'task.observation.gaps': return store!.taskGapReports(request.payload.taskId,request.payload.attemptId,request.payload.afterSeq,request.payload.limit);
        case 'task.observation.gaps.ack': return store!.acknowledgeTaskGaps(request.payload.taskId,request.payload.attemptId,request.payload.receipt);
        case 'task.events.window': return store!.taskWindow(request.payload.taskId,request.payload.attemptId,request.payload.limit);
        case 'task.events.ack': return store!.acknowledgeTaskWindow(request.payload.taskId,request.payload.attemptId,request.payload.receipt);
        case 'task.events': return store!.taskEvents(request.payload.taskId, request.payload.attemptId, request.payload.afterSeq, request.payload.limit);
        case 'submit-workspace': return await acceptWorkspaceStart(store!, workspaces, request.payload);
        case 'agent.register': return await agents.register(request.payload);
        case 'agent.get': {
          const agent=store!.agents.get(request.payload.registrationId);
          const removal = agent.removal ? {platformRemoval: removalPublication(agent.registrationId)} : {};
          if(!agent.runtimeReadRoots)return {...agent,...removal};
          const {count,status}=store!.agents.runtimeReads(request.payload.registrationId);
          return {...agent,...removal,runtimeRead:{count,status}};
        }
        case 'agent.runtime.inspect': return store!.agents.runtimeReads(request.payload.registrationId);
        case 'agent.runtime.configure': {
          store!.agents.configureRuntimeReads(request.payload.registrationId,request.payload.expectedRevision,request.payload.readPaths);
          executionPublication!.reconcile();return store!.agents.runtimeReads(request.payload.registrationId);
        }
        case 'agent.unregister': {
          const agent=store!.agents.unregister(request.payload.registrationId,id=>store!.executionStopped(id));
          executionPublication!.reconcile();observations!.reconcile();
          return {...agent,platformRemoval:removalPublication(agent.registrationId)};
        }
        case 'agent.disable': {const result=agents.disable(request.payload.registrationId);executionPublication!.reconcile();observations!.reconcile();return result;}
        case 'agent.environment': return inspectClaudeEnvironment(store!.agents.get(request.payload.registrationId).agentKind);
        case 'agent.list': return store!.agents.list(request.payload.afterRegistrationId, request.payload.limit);
        case 'agent.enable': {
          const result=await agents.enable(request.payload.registrationId,request.payload.expectedRevision);
          executionPublication!.reconcile();observations!.reconcile();return result;
        }
        case 'agent.refresh': {const result=await agents.refresh(request.payload.registrationId,request.payload.expectedRevision);executionPublication!.reconcile();return result;}
        case 'agent.verify-sandbox': {
          if(request.payload.model&&store!.agents.get(request.payload.registrationId).agentKind!=='claude')throw new AgentRegistrationError('sandbox_probe_model_unsupported');
          try{return await agents.verifySandbox(request.payload.registrationId,request.payload.expectedRevision,(agent,signal)=>agent.agentKind==='claude'?probeRegisteredClaudeSandbox(agent,signal,request.payload.model):probeRegisteredCodexSandbox(agent,signal),request.payload.allowModel);}
          finally{executionPublication!.reconcile();}
        }
        case 'submit-agent': return await acceptRegisteredStart(store!, workspaces, request.payload,guard,request.payload.recovery?new ArtifactStaging(join(realpathSync(config.dataDirectory),'artifact-staging')):undefined);
        case 'status': return store!.startReceipt(request.payload.commandId);
        case 'hosts': return store!.hostPage(request.payload.afterHostId, request.payload.limit);
        case 'events': return store!.collectedEvents(request.payload.scope, request.payload.afterSeq, request.payload.limit);
        case 'approval': case 'respond': {
          const scope = request.operation === 'respond' ? request.payload.response.scope : request.payload.scope;
          const host = registered(scope); const id = host.scope.hostInstanceId;
          return await serial(id, async () => {
            if (signal.aborted) throw new HostControlError('daemon_stopping');
            guard?.();store!.history.assertReadable(id);
            if (request.operation === 'respond' && store!.hostCancellation(id)) throw new HostControlError('task_cancelling');
            if (request.operation === 'respond' && store!.observationStop(id)) throw new HostControlError('host_needs_attention');
            if (request.operation === 'approval' && registered(scope).status === 'exit_recorded') {
              return readApprovalSnapshot(join(host.stateDirectory, 'approvals.sqlite'), { ...scope, interactionId: request.payload.interactionId });
            }
            const connection = clients.get(id);
            if (suspended.has(id)) throw new HostControlError('host_needs_attention');
            if (!connection) throw new HostControlError('host_unavailable');
            try {
              return await connection.client.request(request.operation === 'respond'
                ? { operation: 'respond', payload: { generation: connection.generation, response: request.payload.response } }
                : { operation: 'approval', payload: { interactionId: request.payload.interactionId } });
            } catch (error) {
              if (error instanceof HostControlError && error.message === 'stale_controller') {
                connection.client.close(); clients.delete(id); suspended.add(id);
                store!.setStatus(id, 'needs_attention', 'generation_conflict');
              }
              throw error;
            }
          });
        }
        default: throw new HostControlError('unsupported_operation');
      }
    } catch (error) {
      if (request.operation.startsWith('skills.') && error instanceof Error && /^(invalid_skill|skill_)[a-z_]*$/.test(error.message)) throw new HostControlError(error.message);
      if (error instanceof ArtifactError || error instanceof DaemonStoreError || error instanceof WorkspaceError || error instanceof AgentRegistrationError || error instanceof ExecutionGrantError || error instanceof ObservationError || error instanceof PlatformPairingError) throw new HostControlError(error.message);
      throw error;
    }
  }

  async function reconcile(host: RegisteredHost): Promise<void> {
    const id = host.scope.hostInstanceId;
    if (signal.aborted || store!.history.get(id) || suspended.has(id)) return;
    try {
      let connection = clients.get(id);
      let windowProtocol:number|null=null;
      let stopProtocol:number|null=null;
      if (!connection) {
        const client = await reconnectHost(host.stateDirectory, host.scope);
        if (signal.aborted) { client.close(); return; }
        connection = { client, generation: 0 }; clients.set(id, connection);
        const snapshot = await client.request<ReturnType<HostJournal['snapshot']>>({ operation: 'inspect', payload: {} });
        windowProtocol=snapshot.eventWindowProtocol;
        stopProtocol=snapshot.observationStopProtocol;
        if(snapshot.observationLoss)store!.receiveObservationLoss(id,snapshot.observationLoss);
        if(snapshot.observationStop)store!.receiveObservationStop(id,snapshot.observationStop);
        const ownership = await client.request<{ generation: number }>({ operation: 'acquire', payload: { expectedGeneration: snapshot.generation } });
        connection.generation = ownership.generation;
      } else {
        const snapshot = await connection.client.request<ReturnType<HostJournal['snapshot']>>({ operation: 'inspect', payload: {} });
        windowProtocol=snapshot.eventWindowProtocol;
        stopProtocol=snapshot.observationStopProtocol;
        if(snapshot.observationLoss)store!.receiveObservationLoss(id,snapshot.observationLoss);
        if(snapshot.observationStop)store!.receiveObservationStop(id,snapshot.observationStop);
        if (snapshot.generation !== connection.generation) throw new HostControlError('generation_conflict');
      }
      if(windowProtocol===1){
        const client=connection.client;
        await collectSourceWindows(store!,id,afterSeq=>client.request({operation:'events.window',payload:{afterSeq,limit:64}}),signal);
      }else{
        let cursor = host.cursor;
        for (let pages = 0; pages < 8 && !signal.aborted; pages++) {
          const page = await connection.client.request<ReturnType<HostJournal['events']>>({ operation: 'events', payload: { afterSeq: cursor, limit: 64 } });
          cursor = store!.ingest(id, page);
          if (cursor === page.lastSeq) break;
        }
      }
      if (!signal.aborted) {
        const collection=store!.sourceCollection(id),receipt=store!.observationReceipt(id);
        const gap=receipt.receivedThroughSeq<collection.scannedThroughSeq;
        store!.setStatus(id,gap?'needs_attention':'attached',gap?'observation_gap':null);
        store!.ensureObservationStop(id);
        if(stopProtocol===1){
          const stop=store!.claimObservationStop(id);
          if(stop){
            try{store!.receiveObservationStop(id,await connection.client.request({operation:'stop.observation',payload:{generation:connection.generation,stopId:stop.stopId}}));}
            catch(error){if(error instanceof HostControlError&&error.message==='stale_controller')throw new HostControlError('generation_conflict');throw error;}
          }
        }
      }
      if (!signal.aborted) {
        const cancellation = store!.claimTaskCancellation(id);
        if (cancellation) {
          try {
            const reply = await connection.client.request<{ accepted: boolean }>({ operation: 'cancel', payload: { generation: connection.generation, cancellationId: cancellation.cancellationId } });
            if (reply.accepted !== true) throw new HostControlError('invalid_cancel_reply');
            store!.cancellationDelivered(cancellation.taskId, true);
          } catch (error) {
            store!.cancellationDelivered(cancellation.taskId, false);
            if (error instanceof HostControlError && error.message === 'stale_controller') throw new HostControlError('generation_conflict');
            throw error;
          }
        }
      }
    } catch (error) {
      clients.get(id)?.client.close(); clients.delete(id);
      if (signal.aborted) return;
      if (error instanceof DaemonStoreError && !permanent.has(error.message)&&!repairable.has(error.message)) throw error;
      // SQLite failures are local persistence failures, not a reason to advance or silently reconnect.
      if (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE')) throw error;
      const diagnostic = reason(error);
      if (permanent.has(diagnostic)) { store!.setStatus(id, 'needs_attention', diagnostic); suspended.add(id); return; }
      await collectOffline(host);
    }
  }
  async function collectOffline(host: RegisteredHost): Promise<void> {
    const id = host.scope.hostInstanceId; let journal: HostJournal | undefined;
    try {
      journal = new HostJournal(join(host.stateDirectory, 'events.sqlite'), host.scope, true);
      const loss=journal.observationLoss();if(loss)store!.receiveObservationLoss(id,loss);
      if(journal.sequenceBoundary()==='allocated'){
        const source=journal;
        await collectSourceWindows(store!,id,afterSeq=>source.eventWindow(afterSeq,64),signal);
      }
      store!.ensureObservationStop(id);
      const stop=journal.observationStop();if(stop)store!.receiveObservationStop(id,stop);
      // Online collection may have committed pages before the connection failed.
      let cursor = store!.hosts().find(h => h.scope.hostInstanceId === id)!.cursor;
      const snapshot = journal.snapshot(false);
      if (cursor > snapshot.lastSeq) throw new HostControlError('invalid_cursor');
      if(journal.sequenceBoundary()==='legacy_max')for (let pages = 0; pages < 8 && cursor < snapshot.lastSeq; pages++) cursor = store!.ingest(id, journal.events(cursor, 64));
      const gap=cursor<store!.sourceCollection(id).scannedThroughSeq;
      if(snapshot.seal&&(snapshot.seal.protocolVersion===2||cursor===snapshot.lastSeq))store!.acceptSeal(id,snapshot.seal);
      else if(gap)store!.setStatus(id,'needs_attention','observation_gap');
      else store!.setStatus(id, snapshot.observation === 'exit_recorded' && cursor >= snapshot.lastSeq ? 'exit_recorded' : 'execution_unknown');
      if(store!.executionStopped(id))cleanupHostScratch(host.stateDirectory);
    } catch (error) {
      if (error instanceof DaemonStoreError && !permanent.has(error.message)&&!repairable.has(error.message)) throw error;
      if (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE') && journal) throw error;
      const diagnostic = reason(error); const blocked = permanent.has(diagnostic);
      store!.setStatus(id, blocked||repairable.has(diagnostic) ? 'needs_attention' : 'execution_unknown', diagnostic);
      if (blocked) suspended.add(id);
    } finally { journal?.close(); }
  }
}
