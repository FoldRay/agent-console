import {NodeHistoryRetention,parseNodeHistoryRetention} from '@agent-console/orchestration/runtime/node-history-retention';
import {NodeArtifactRetention,parseNodeArtifactRetention} from '@agent-console/orchestration/runtime/node-artifact-retention';
import {EventRetention,parseEventRetention} from '@agent-console/orchestration/runtime/event-retention';
import type {EventRetentionPolicy} from '@agent-console/orchestration/runtime/event-retention';
import {ArtifactRetention,parseArtifactRetention} from '@agent-console/orchestration/runtime/artifact-retention';
import type {ArtifactRetentionPolicy} from '@agent-console/orchestration/runtime/artifact-retention';
import { initializeWorkerState, recordWorkerState, bindWorkerScope } from '@agent-console/orchestration/runtime/worker-state';
import { randomUUID } from 'node:crypto';
import { ControlInbox, ControlRejection } from '@agent-console/orchestration';
import type { ControlRequest, JsonValue, WorkerLease } from '@agent-console/orchestration';
import { applyDomainControl } from '@agent-console/orchestration/runtime/domain-controls';
import { installWorkerWriteFence } from '@agent-console/orchestration/runtime/worker-fence';
import { requestContext } from '@agent-console/orchestration/runtime/request-context';
import type { DemoStore } from '@agent-console/orchestration/runtime/demo-store';
import type { DemoEngine } from '@agent-console/orchestration/runtime/demo-engine';

export interface WorkerOptions {
  nodeHistoryRetention?:ArtifactRetentionPolicy;
  nodeArtifactRetention?:ArtifactRetentionPolicy;
  artifactRetention?:ArtifactRetentionPolicy;
  eventRetention?:EventRetentionPolicy;
  teamId: string;
  store: DemoStore;
  /** The transport must carry this lease to the gateway for receive-side fencing. */
  createEngine: (inbox: ControlInbox, lease: WorkerLease) => DemoEngine;
  handle: (request: ControlRequest, engine: DemoEngine) => JsonValue;
  authorize: (request: ControlRequest & {id: string}) => void | Promise<void>;
  refresh?: () => Promise<void>;
  recover?: (request:ControlRequest,engine:DemoEngine,authorize:()=>Promise<void>)=>Promise<JsonValue>;
  onError: (code: string) => void;
  owner?: string;
  leaseMs?: number;
  tickMs?: number;
}

/** Owns orchestration lifetime independently of HTTP requests. One instance owns one team DB. */
export function startWorker(options: WorkerOptions) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(options.teamId)) throw Error('invalid_worker_team');
  const retentionPolicy=parseArtifactRetention(options.artifactRetention),retention=new ArtifactRetention(options.store);
  const historyPolicy=parseNodeHistoryRetention(options.nodeHistoryRetention),historyRetention=new NodeHistoryRetention(options.store);
  const nodePolicy=parseNodeArtifactRetention(options.nodeArtifactRetention),nodeRetention=new NodeArtifactRetention(options.store);
  const eventPolicy=parseEventRetention(options.eventRetention),eventRetention=new EventRetention(options.store);
  const ttl = options.leaseMs ?? 15000, interval = options.tickMs ?? 500;
  if (!Number.isInteger(interval) || interval < 10 || interval > 5000) throw Error('invalid_worker_interval');
  const inbox = new ControlInbox(options.store.db);
  initializeWorkerState(inbox);bindWorkerScope(inbox,options.teamId);
  let lease = inbox.acquire(options.owner ?? randomUUID(), ttl);
  let closing = false, lost = false, active: Promise<void> | null = null, closePromise: Promise<void> | null = null;
  let lastError: string | null = null;
  let engine: DemoEngine;
  // Fence existing tables before initialization, then include any newly initialized tables.
  try { installWorkerWriteFence(inbox, lease); options.store.reloadRuns(); engine = options.createEngine(inbox, lease); installWorkerWriteFence(inbox, lease); }
  catch (error) { try { inbox.release(lease); } catch { /* A replacement lease must never be released during cleanup. */ } throw error; }
  const failure = (cause: unknown) => {
    const code = cause instanceof Error && /^[a-z_]{1,80}$/.test(cause.message) ? cause.message : 'worker_operation_failed';
    if (code === 'worker_lease_lost') { lost = true; clearInterval(timer); clearInterval(renewal); }
    if (lastError !== code) { lastError = code; options.onError(code); }
  };
  const renew = () => {
    if (lost) return;
    try { lease = inbox.renew(lease, ttl); } catch (error) { failure(error); }
  };
  const turn = async () => {
    inbox.assertLease(lease);
    // Keep the batch bounded so busy API writers cannot starve task reconciliation.
    for (let index = 0; index < 32 && !closing; index++) {
      const pending = inbox.pending();
      if (!pending) break;
      let rejection: ControlRejection | undefined;
      let asynchronousResult: JsonValue | undefined;
      try {
        if (pending.teamId !== options.teamId) throw new ControlRejection('worker_team_mismatch');
        await options.authorize(pending);
        if(pending.operation==='run.recover'){
          if(!options.recover)throw new ControlRejection('unsupported_run_control');
          await options.refresh?.();
          asynchronousResult=await options.recover(pending,engine,async()=>{
            inbox.assertLease(lease);await options.authorize(pending);inbox.assertLease(lease);
          });
        }
      } catch (error) {
        if (!(error instanceof ControlRejection)) throw error;
        rejection = error;
      }
      if (closing) break;
      // Network authorization finishes before opening the SQLite write transaction.
      applyDomainControl(options.store, inbox, lease, request => pending.operation==='run.recover'?asynchronousResult!:options.handle(request, engine), request => {
        if (request.teamId !== pending.teamId || request.actorId !== pending.actorId || request.requestId !== pending.requestId || request.operation !== pending.operation) throw Error('control_changed');
        inbox.assertLease(lease);
        if (rejection) throw rejection;
      });
    }
    if (!closing) await options.refresh?.();
    if (!closing) await requestContext.run({ actor: 'system' }, () => engine.tick());
    if(!closing)retention.tick(retentionPolicy,()=>inbox.assertLease(lease));
    if(!closing)eventRetention.tick(eventPolicy,()=>inbox.assertLease(lease));
    if(!closing)await nodeRetention.tick(nodePolicy,()=>inbox.assertLease(lease),async(run,task,manifest)=>{
      if(!engine.devices)throw Error('artifact_release_transport_unavailable');
      return engine.devices.context(options.store,run,task).rpc.call({operation:'artifacts.release',payload:{taskId:task.id,attemptId:manifest.attemptId,manifest}});
    });
    if(!closing)await historyRetention.tick(historyPolicy,()=>inbox.assertLease(lease),async(run,task,receipt)=>{
      if(!engine.devices)throw Error('history_release_transport_unavailable');
      return engine.devices.context(options.store,run,task).rpc.call({operation:'task.history.release',payload:{taskId:task.id,attemptId:receipt.scope.attemptId,receipt}});
    });
    recordWorkerState(inbox,lease,engine);
  };
  const pump = () => {
    if (closing || lost || active) return;
    active = turn().then(() => { lastError = null; }).catch(failure).finally(() => { active = null; });
  };
  const renewal = setInterval(renew, Math.floor(ttl / 3));
  const timer = setInterval(pump, interval);
  // Schedule after both timers exist, including the immediate lease-loss error path.
  queueMicrotask(pump);
  return {
    get status() { return { owner: lease.owner, epoch: lease.epoch, state: lost ? 'lease_lost' : closing ? 'stopping' : lastError ? 'degraded' : 'running', error: lastError, busy: active !== null }; },
    async close() {
      if (closePromise) return closePromise;
      closing = true; clearInterval(timer);
      closePromise = (async () => {
        // Keep renewing during bounded in-flight RPCs; stop only after the engine has drained.
        await active;
        clearInterval(renewal);
        if (!lost) { try { inbox.release(lease); } catch (error) { failure(error); } }
        // Fences remain installed: no late callback may write after releasing ownership.
      })();
      return closePromise;
    },
  };
}
