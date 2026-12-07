import { readFileSync, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import WebSocket from 'ws';
import { DEMO_MAX_BYTES, DEMO_PROTOCOL, parseDemoCall, HostControlError } from '@agent-console/contracts';
import type { DemoCall } from '@agent-console/contracts';
import { readDaemonDescriptor, connectDaemonControl, readTaskResult, ArtifactStaging, uploadStagedArtifact } from '@agent-console/local-runtime';

export interface DemoConnectorConfig { dataDirectory: string; url: string; credentialFile: string; workspaceId: string; agentIds: string[]; name: string; simulated?: boolean }
export async function runDemoConnector(config: DemoConnectorConfig, signal: AbortSignal) {
  const url = new URL(config.url);
  if (!['ws:', 'wss:'].includes(url.protocol) || (url.protocol === 'ws:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) || url.username || url.password || url.search || url.hash) throw new Error('invalid_demo_url');
  async function execute(call: DemoCall): Promise<unknown> {
    const client = await connectDaemonControl(readDaemonDescriptor(config.dataDirectory), 20000);
    try {
      if (call.operation === 'inventory') {
        const list = await client.request<any>({ operation: 'agent.list', payload: { afterRegistrationId: null, limit: 64 } });
        const workspace = await client.request<any>({ operation: 'workspace.get', payload: { workspaceId: config.workspaceId } });
        const lifecycle = await client.request<any>({ operation: 'daemon.lifecycle', payload: {} });
        return { name: config.name, simulated: config.simulated === true, workspace: { workspaceId: workspace.workspaceId, repository: workspace.repository, enabled: workspace.enabled },
          lifecycle, agents: list.items.filter((a: any) => config.agentIds.includes(a.registrationId)).map((a: any) => ({ id: a.registrationId, kind: a.agentKind, enabled: a.enabled, revision: a.revision, version: a.probe.version, status: a.probe.status })) };
      }
      if ((call.operation === 'skills.list' || call.operation === 'skills.read') && call.payload.workspaceId !== config.workspaceId) throw new HostControlError('workspace_forbidden');
      if (call.operation === 'workspace.prepare' && call.payload.workspaceId !== config.workspaceId) throw new Error('workspace_forbidden');
      if (call.operation === 'submit-agent' && !config.agentIds.includes(call.payload.registrationId)) throw new Error('agent_forbidden');
      if ('taskId' in call.payload) {
        if (call.operation !== 'workspace.prepare') {
          const task = await client.request<any>({ operation: 'workspace.task', payload: { taskId: call.payload.taskId as string } });
          if (!task || task.workspaceId !== config.workspaceId) throw new Error('task_forbidden');
        }
      }
      if (call.operation === 'status' || call.operation === 'events' || call.operation === 'approval' || call.operation === 'respond') {
        let afterTaskId: string | null = null;
        let authorized = false;
        while (!authorized) {
          const page: any = await client.request<any>({ operation: 'task.list', payload: { workspaceId: config.workspaceId, registrationId: null, afterTaskId, limit: 64 } });
          for (const item of page.items) {
            let afterAttemptId: string | null = null;
            while (!authorized) {
              const attempts: any = await client.request<any>({ operation: 'task.attempts', payload: { taskId: item.taskId, afterAttemptId, limit: 64 } });
              for (const attempt of attempts.items) {
                if (call.operation === 'status') {
                  if (attempt.commandId === call.payload.commandId) { authorized = true; break; }
                } else {
                  const scope = call.operation === 'respond' ? call.payload.response.scope : call.payload.scope;
                  const s = attempt.receipt?.scope;
                  if (s && s.hostInstanceId === scope.hostInstanceId && s.attemptId === scope.attemptId && s.sessionBindingId === scope.sessionBindingId) {
                    authorized = true; break;
                  }
                }
              }
              if (authorized || !attempts.nextAfterAttemptId) break;
              afterAttemptId = attempts.nextAfterAttemptId;
            }
            if (authorized) break;
          }
          if (authorized || !page.nextAfterTaskId) break;
          afterTaskId = page.nextAfterTaskId;
        }
        if (!authorized) {
          if (call.operation === 'status') return null;
          throw new HostControlError('task_forbidden');
        }
      }
      if (call.operation === 'artifacts.upload') {
        const origin=new URL(url);origin.protocol=url.protocol==='wss:'?'https:':'http:';
        return uploadStagedArtifact(new ArtifactStaging(join(realpathSync(config.dataDirectory),'artifact-staging')),call.payload,origin.origin,async()=>{
          const snapshot=await client.request<any>({operation:'task.inspect',payload:{taskId:call.payload.taskId}});
          if(!snapshot.host?.executionStopped||snapshot.host.scope.attemptId!==call.payload.attemptId)throw new HostControlError('artifact_execution_not_stopped');
        });
      }
      if (call.operation === 'artifact') {
        const task = await client.request<any>({ operation: 'workspace.task', payload: call.payload });
        return readTaskResult(task.directory);
      }
      return await client.request(call);
    } finally { client.close(); }
  }
  let failures = 0;
  while (!signal.aborted) {
    const outcome = await new Promise<'retry' | 'auth_required'>(resolveDone => {
      let ws: WebSocket | undefined, ended = false, busy = false, lastSeen = Date.now();
      const finish = (outcome: 'retry' | 'auth_required') => { if (ended) return; ended = true; clearInterval(tick); signal.removeEventListener('abort', stop); ws?.terminate(); resolveDone(outcome); };
      const stop = () => finish('retry');
      const tick = setInterval(() => { if (Date.now() - lastSeen > 30000) finish('retry'); else if (ws?.readyState === WebSocket.OPEN) ws.ping(); }, 5000);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) { stop(); return; }
      try {
        const token = readFileSync(config.credentialFile, 'utf8').trim();
        if (!/^[a-f0-9]{64}$/.test(token)) { finish('auth_required'); return; }
        ws = new WebSocket(url, DEMO_PROTOCOL, { headers: { Authorization: `Bearer ${token}` }, maxPayload: DEMO_MAX_BYTES, perMessageDeflate: false, handshakeTimeout: 10000, followRedirects: false });
        ws.on('error', () => finish('retry'));
        ws.on('close', code => finish(code === 4401 || code === 4409 ? 'auth_required' : 'retry'));
        ws.on('unexpected-response', (_request, response) => { response.resume(); finish(response.statusCode === 401 || response.statusCode === 403 ? 'auth_required' : 'retry'); });
        ws.on('pong', () => { lastSeen = Date.now(); });
        ws.on('open', () => { lastSeen = Date.now(); failures = 0; });
        ws.on('message', raw => {
          if (ended) return; lastSeen = Date.now();
          let message: { id: string; call: DemoCall };
          try { message = JSON.parse(raw.toString()); if (!message || typeof message.id !== 'string' || !/^[\w-]{1,128}$/.test(message.id) || Object.keys(message).length !== 2) throw new Error(); message.call = parseDemoCall(message.call); }
          catch { ws?.close(4400); return; }
          const reply = (body: object) => { if (!ended && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: message.id, ...body })); };
          if (busy) { reply({ ok: false, error: 'node_busy' }); return; }
          busy = true;
          void execute(message.call).then(data => reply({ ok: true, data })).catch(error => {
            const known = error instanceof HostControlError && /^[a-z_]{1,80}$/.test(error.message);
            reply({ ok: false, error: known ? error.message : 'node_operation_failed' });
          }).finally(() => { busy = false; });
        });
      } catch { finish('retry'); }
    });
    if (outcome === 'auth_required') throw new Error('demo_node_auth_required');
    if (!signal.aborted) try { await pause(Math.min(30000, 500 * 2 ** Math.min(failures++, 6)), undefined, { signal }); } catch { /* stopped */ }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const abort = new AbortController(); process.on('SIGTERM', () => abort.abort()); process.on('SIGINT', () => abort.abort());
  try { await runDemoConnector(JSON.parse(readFileSync(process.argv[2]!, 'utf8')), abort.signal); }
  catch { process.stderr.write('Demo node stopped; check pairing configuration and local daemon.\n'); process.exitCode = 1; }
}
