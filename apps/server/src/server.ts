import { consoleScope, isWorkbenchPath, terminalInstance, terminalTargetId } from '@agent-console/contracts';
import { protectRunProjection } from './run-projection.ts';
import { ControlInbox, ControlRejection } from '@agent-console/orchestration';
import type { ControlOperation, ControlRequest } from '@agent-console/orchestration';
import { initializeWorkerState, readWorkerState, bindWorkerScope } from '@agent-console/orchestration/runtime/worker-state';
import { startWorkerGateway } from './worker-gateway.ts';
import {artifactMediaType,artifactByteRange} from './artifact-preview.ts';
import { ExecutionDirectory } from './execution-directory.ts';
import { createTaskTerminals } from './task-terminal.ts';
import { attachTerminalGateway } from './terminal-gateway.ts';
import { attachExecutionGateway } from './execution-gateway.ts';
import { ExecutionRouter } from './execution-router.ts';
import { HttpError } from './http-error.ts';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { DemoStore, terminal, runPresentation } from './demo-store.ts';
import { ApiExecution } from './api-execution.ts';
import { DemoEngine } from './demo-engine.ts';
import { managedTaskPage } from './task-monitor.ts';
import { DevicePairingService } from './device-pairing.ts';
import { join } from 'node:path';
import { DeviceRegistry, DeviceRegistryError } from './device-registry.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export interface ConsoleServerConfig {
  directory: string;
  webDirectory: string;
  port: number;
  worker: {credentialFile: string; port?: number};
}

export async function startConsoleServer(config: ConsoleServerConfig) {
  mkdirSync(config.directory, {recursive:true, mode:0o700});
  const {teamId, ownerSubject} = consoleScope;
  const deviceOwner = {teamId, subject:ownerSubject, displayName:'Agent Console'};
  // Earlier installs kept device bindings and the platform ledger under these paths.
  const priorRegistry = join(config.directory, 'identity.sqlite');
  const registryDb = new DatabaseSync(existsSync(priorRegistry) ? priorRegistry : join(config.directory,'devices.sqlite'));
  registryDb.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  const devices = new DeviceRegistry(registryDb, (scope, owner) => {
    if (scope !== teamId || owner !== ownerSubject) throw new DeviceRegistryError(403,'device_owner_mismatch');
  });
  const executionDirectory = new ExecutionDirectory(registryDb, devices);
  const devicePairing = new DevicePairingService(devices);
  const priorDirectory = join(config.directory, 'teams', teamId);
  const directory = existsSync(join(priorDirectory,'platform.sqlite')) ? priorDirectory : config.directory;
  const store = new DemoStore(join(directory,'platform.sqlite'));
  const inbox = new ControlInbox(store.db);
  initializeWorkerState(inbox);
  bindWorkerScope(inbox,teamId);
  let workerGateway: Awaited<ReturnType<typeof startWorkerGateway>> | undefined;
  const refreshRuntime = () => {
    store.refreshProjection();
    const state = readWorkerState(inbox);
    engine.online = state.available && state.online;
  };
  let origin = '', stopped = false;
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => {
      res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      res.end(JSON.stringify(value));
    };
    if (stopped) { json(503, { error: 'server_stopping' }); return; }
    const expectedHost = new URL(origin).host;
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (req.headers.host !== expectedHost) { json(403, { error: 'host_forbidden' }); return; }
    try {
      const url = new URL(req.url ?? '/', origin);
      const artifactUpload = /^\/artifact-uploads\/([a-z0-9][a-z0-9-]{0,63})\/([a-f0-9]{64})\/(file-[0-9]{2})$/.exec(url.pathname);
      if (artifactUpload && req.method === 'PUT') {
        const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
        if (artifactUpload[1] !== teamId || !token || url.search || req.headers['content-type'] !== 'application/octet-stream') throw new HttpError(403,'artifact_upload_unauthorized');
        const authorizeUpload = async (owner: import('./artifact-archive.ts').ArtifactOwner) => {
          store.refreshProjection();
          const task = store.findRun(owner.runId)?.tasks.find(t => t.id === owner.taskId);
          if (!task || task.command?.command?.scope?.attemptId !== owner.attemptId || task.artifactCollectionId !== artifactUpload[2] || (task.executionTarget?.deviceId ?? null) !== owner.deviceId) throw new HttpError(403,'artifact_scope_mismatch');
          if (owner.deviceId) devices.executionDevice(owner.deviceId,teamId);
        };
        const result = await store.artifacts.upload(artifactUpload[2]!, artifactUpload[3]!, token, req, authorizeUpload);
        json(200, result); return;
      }
      if(await devicePairing.handleNative(req,res,url))return;
      const page = isWorkbenchPath(url.pathname);
      if ((req.method === 'GET' || req.method === 'HEAD') && (page || /^\/assets\/[A-Za-z0-9_-]+\.(js|css)$/.test(url.pathname))) {
        const nonce = randomBytes(18).toString('base64');
        if (page) {
          res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
        }
        const name = page ? 'index.html' : url.pathname.slice(1);
        res.setHeader('Content-Type', name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        const content = readFileSync(join(config.webDirectory, name));
        res.end(name === 'index.html' ? content.toString('utf8').replace('__FLEET_NONCE__', nonce) : content); return;
      }
      if (!url.pathname.startsWith('/api/')) throw new HttpError(404,'not_found');
      const site = req.headers['sec-fetch-site'];
      if ((site && site !== 'same-origin' && site !== 'none') ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (req.method !== 'GET' && req.headers.origin !== origin)) throw new HttpError(403,'origin_forbidden');
      const taskTerminal = /^\/api\/runs\/([\w-]+)\/tasks\/([\w-]+)\/terminal$/.exec(url.pathname);
      if (req.method === 'GET' && taskTerminal) {
        taskTerminals.open(res,taskTerminal[1]!,taskTerminal[2]!,url.searchParams.get('attemptId'));
        return;
      }
      refreshRuntime();
      let body: any = null;
      if (req.method === 'POST') {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 800000) throw new Error('request_too_large'); chunks.push(chunk); }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }
      const submitControl=async(operation:ControlOperation,payload:unknown)=>{
        const requestId=operation==='run.create'||operation==='supervisor.create'||operation==='run.recover'||operation==='run.recheck'?body?.requestId:req.headers['x-fleet-request-id']??randomUUID();
        if(typeof requestId!=='string')throw new Error('invalid_control_request');
        let receipt=inbox.enqueue({teamId,actorId:ownerSubject,requestId,operation,payload:payload as ControlRequest['payload']});
        const until=Date.now()+1000;
        while(receipt.state==='pending'&&Date.now()<until&&!stopped){await new Promise(resolve=>setTimeout(resolve,20));receipt=inbox.get(teamId,ownerSubject,receipt.id);}
        if(receipt.state==='rejected')throw new Error(receipt.error!);
        if(receipt.state==='pending'){json(202,{accepted:true,control:receipt});return;}
        refreshRuntime();
        if(operation==='run.create'||operation==='supervisor.create'){
          const run=store.get((receipt.result as {id:string}).id);json(202,run);
        }else json(202,receipt.result);
      };
      const terminalPath=/^\/api\/devices\/([a-f0-9-]{36})\/terminals(\/history)?$/.exec(url.pathname);
      if(terminalPath){
        const id=terminalPath[1]!;
        devices.owned(id,deviceOwner);
        if(req.method==='GET'&&!terminalPath[2]){
          const targets=terminalGateway.list(id);
          res.setHeader('Cache-Control','no-store');
          json(200,targets);
          return;
        }
        if(req.method==='POST'){
          if(terminalPath[2]){
            if(!terminalTargetId(body?.targetId) || (body.instance!==undefined&&!terminalInstance(body.instance)) ||
               (body.before!==undefined&&(!Number.isSafeInteger(body.before)||body.before<=0||body.instance!==undefined)))
              throw new HttpError(400,'invalid_terminal_request');
            res.setHeader('Cache-Control','no-store');
            json(200,await terminalGateway.history(id,body.targetId,body.instance,body.before,()=>{ devices.owned(id,deviceOwner); }));return;
          }
          if(!body||typeof body.targetId!=='string'||typeof body.create!=='boolean'||(body.create ? body.instance!==undefined : !terminalInstance(body.instance)))throw new HttpError(400,'invalid_terminal_request');
          json(200,terminalGateway.ticket(id,body.targetId,body.create,body.instance,()=>{ devices.owned(id,deviceOwner); }));return;
        }
      }
      if(req.method==='GET'&&url.pathname==='/api/execution-resources'){json(200,engine.devices!.resources(store));return;}
      if(req.method==='GET'&&url.pathname==='/api/devices'){json(200,devices.list(deviceOwner));return;}
      if(req.method==='POST'&&url.pathname==='/api/device-pairings/preview'){json(200,devicePairing.preview(deviceOwner.subject,body));return;}
      if(req.method==='POST'&&url.pathname==='/api/device-pairings/approve'){
        const result=devicePairing.approve(deviceOwner,body);json(200,result);return;
      }
      const revokeDevice=/^\/api\/devices\/([a-f0-9-]+)\/revoke$/.exec(url.pathname);
      if(req.method==='POST'&&revokeDevice){
        if(!body||Object.keys(body).length!==0)throw new DeviceRegistryError(400,'invalid_pairing');
        const result=devices.revoke(revokeDevice[1]!,deviceOwner);executionGateway.disconnect(revokeDevice[1]!);terminalGateway.disconnect(revokeDevice[1]!);json(200,result);return;
      }
      if (req.method === 'GET' && url.pathname === '/api/node-tasks') {
        json(200, managedTaskPage(store.runs.values(), task=>task.executionTarget ? executionGateway.online(teamId,task.executionTarget.deviceId) : false, url.searchParams, Date.now(), engine.online)); return;
      }
      if(req.method==='POST'){
        if(['/api/runs','/api/supervisor-runs'].includes(url.pathname)&&typeof body?.requestId==='string')body.requestId=createHash('sha256').update(JSON.stringify([ownerSubject,body.requestId])).digest('hex');
      }
      const receiptPath=/^\/api\/controls\/([a-f0-9-]{36})$/.exec(url.pathname);
      if(req.method==='GET'&&receiptPath){
        const receipt=inbox.get(teamId,ownerSubject,receiptPath[1]!);
        json(200,receipt);return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const worker=readWorkerState(inbox);
        json(200, { ...(worker?{worker:{available:worker.available,pending:worker.pending,epoch:worker.epoch,observedAt:worker.observedAt}}:{}),
          online: engine.online,
          executionResources: engine.devices!.resources(store), inventory: null,
          runs: [...store.runs.values()].reverse().map(r => ({ id: r.id, observationSummary:store.observation.summary(r.id), ...(r.caller?{caller:r.caller}:{}), ...runPresentation(r), kind: r.kind, phase: r.kind === 'supervisor' ? r.state : null, state: r.state, createdAt: r.createdAt, pendingApprovals: terminal.has(r.state) || r.cancelRequested ? 0 : r.tasks.filter(t=>!terminal.has(t.state)&&t.state!=='cancelling').reduce((n,t)=>n+Object.values(t.approvals).filter(a=>a.status==='pending'&&!t.decisions[a.request.scope.interactionId]&&Date.parse(a.request.expiresAt)>Date.now()).length,0), taskCount: r.tasks.length, workflowId: r.kind === 'workflow' ? r.workflow.source?.id ?? null : null, supervisorId: r.kind === 'supervisor' ? r.supervisor.config.id : null, revision: r.kind === 'supervisor' ? r.supervisor.config.revision : r.workflow.source?.revision ?? null, completed: r.tasks.filter(t => terminal.has(t.state)).length, active: r.tasks.filter(t => (!!t.command||!!t.external) && !terminal.has(t.state)).length })) }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/catalog') {
        const {roles, workflows, supervisors} = store.catalog.list();
        json(200, {roles, workflows, supervisors, skills:[]});
        return;
      }
      const catalogKinds = {'/api/roles':'roles', '/api/workflows':'workflows', '/api/supervisors':'supervisors'} as const;
      if (req.method === 'POST' && Object.hasOwn(catalogKinds, url.pathname)) {
        await submitControl('catalog.save', {kind:catalogKinds[url.pathname as keyof typeof catalogKinds], body});
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/runs') { await submitControl('run.create', body); return; }
      if (req.method === 'POST' && url.pathname === '/api/supervisor-runs') { await submitControl('supervisor.create', body); return; }
      const match = /^\/api\/runs\/([\w-]+)(?:\/(cancel|decision|artifact|control|attempts|attempt|gaps|gap-sources|evidence|recover|recheck))?$/.exec(url.pathname);
      if (match) {
        const run = store.get(match[1]!);
        if (req.method === 'GET' && !match[2]) { json(200, { ...run, observationSummary:store.observation.summary(run.id), ...runPresentation(run), ...(run.kind==='supervisor'?{workflowRuns:(run.supervisor.childRuns??[]).map(ref=>{const child=store.get(ref.runId);return{id:child.id,name:runPresentation(child).configName,state:child.state,workflowRevision:ref.workflowRevision,taskCount:child.tasks.length,completed:child.tasks.filter(task=>terminal.has(task.state)).length};})}:{}), tasks: run.tasks.map(t => ({ ...t,nodeHistory:t.command?.command?.scope?.attemptId?store.nodeHistory.summary(t.id,t.command.command.scope.attemptId):null,eventHistory:t.command?.command?.scope?.attemptId?store.eventHistory.summary(t.id,t.command.command.scope.attemptId):null,executionEvidence:t.command?.command?.scope?.attemptId?store.executionEvidence.summary(t.id,t.command.command.scope.attemptId):null,sourceGapSummary:t.command?.command?.scope?.attemptId?store.sourceGapReports.summary(t.id,t.command.command.scope.attemptId):null, observationGaps:t.command?.command?.scope?.attemptId?store.gaps.summary(t.id,t.command.command.scope.attemptId):[], observationRecheck:t.command?.command?.scope?.attemptId?store.sourceRechecks.latest(t.id,t.command.command.scope.attemptId):null,observationSource:t.command?.command?.scope?.attemptId?store.sources.get(t.id,t.command.command.scope.attemptId):null,observationReceipt:t.command?.command?.scope?.attemptId?store.observationDetails(t.id,t.command.command.scope.attemptId):null,observationSeal:t.command?.command?.scope?.attemptId?store.seals.get(t.id,t.command.command.scope.attemptId):null, observationIncident:t.command?.command?.scope?.attemptId?store.observation.get(t.id,t.command.command.scope.attemptId):null, ...(t.node.api?{apiExecution:engine.api?.projection(t)}:{}), recoveryAction:engine.recoveryAvailability(run,t), artifacts:t.artifactCollectionId?store.artifacts.view(t.artifactCollectionId):null, events: store.events(t.id).slice(-250) })) }); return; }
        if(req.method==='GET'&&(match[2]==='attempts'||match[2]==='attempt'||match[2]==='gaps'||match[2]==='gap-sources'||match[2]==='evidence')){
          const task=run.tasks.find(t=>t.id===url.searchParams.get('taskId'));if(!task)throw new Error('task_not_found');
          const integer=(key:string,fallback:number,max:number)=>{const raw=url.searchParams.get(key);if(raw!==null&&!/^(0|[1-9][0-9]*)$/.test(raw))throw new Error('invalid_attempt_query');const value=raw===null?fallback:Number(raw);if(!Number.isSafeInteger(value)||value<0||value>max)throw new Error('invalid_attempt_query');return value;};
          const limit=integer('limit',match[2]==='gap-sources'?4:match[2]==='gaps'?8:32,match[2]==='gap-sources'?4:match[2]==='gaps'?16:64);if(limit===0)throw new Error('invalid_attempt_query');
          if(match[2]==='attempts'){json(200,store.attempts(task.id,url.searchParams.get('afterAttemptId'),limit));return;}
          const attemptId=url.searchParams.get('attemptId');if(!attemptId)throw new Error('invalid_attempt_query');
          const attempt=store.attempt(task.id,attemptId);
          if(match[2]==='evidence'){const kind=url.searchParams.get('kind')??'control';if(kind!=='control'&&kind!=='approval')throw Error('invalid_attempt_query');json(200,store.executionEvidence.history(task.id,attemptId,kind,integer('afterSeq',0,Number.MAX_SAFE_INTEGER),limit));return;}
          if(match[2]==='gap-sources'){json(200,store.sourceGapReports.history(task.id,attemptId,integer('afterSeq',0,Number.MAX_SAFE_INTEGER),limit));return;}
          if(match[2]==='gaps'){json(200,store.gaps.history(task.id,attemptId,url.searchParams.get('gapId')??'',integer('afterRevision',0,Number.MAX_SAFE_INTEGER),limit));return;}
          const summary=store.eventSummary(task.id,attemptId),after=integer('afterSeq',0,summary.lastSeq),eventPage=store.eventHistory.page(task.id,attemptId,after,limit);
          json(200,{...attempt,nodeHistory:store.nodeHistory.summary(task.id,attemptId),executionEvidence:store.executionEvidence.summary(task.id,attemptId),sourceGapSummary:store.sourceGapReports.summary(task.id,attemptId),observationGaps:store.gaps.summary(task.id,attemptId),observationRecheck:store.sourceRechecks.latest(task.id,attemptId),observationSource:store.sources.get(task.id,attemptId),observationReceipt:store.observationDetails(task.id,attemptId),observationSeal:store.seals.get(task.id,attemptId),observationIncident:store.observation.get(task.id,attemptId),taskId:task.id,attemptId,...eventPage,...summary,artifacts:attempt.artifactCollectionId?store.artifacts.view(attempt.artifactCollectionId):null});return;
        }
        if (req.method === 'POST') {
          if (match[2] === 'cancel') { await submitControl('run.cancel', {runId:run.id}); return; }
          const actions = {decision:'run.decide', recheck:'run.recheck', recover:'run.recover', control:'supervisor.control'} as const;
          if (match[2] && Object.hasOwn(actions, match[2])) {
            await submitControl(actions[match[2] as keyof typeof actions], {runId:run.id, body}); return;
          }
        }
        if (req.method === 'GET' && match[2] === 'artifact') {
          if (run.kind === 'supervisor' && !url.searchParams.has('taskId') && run.supervisor.final) { res.writeHead(200, { 'Content-Type':'text/plain; charset=utf-8','Content-Disposition':'attachment; filename=summary.md','Cache-Control':'no-store' });res.end(run.supervisor.final.text);return; }
          const current = run.tasks.find(t => t.id === url.searchParams.get('taskId'));
          if(!current)throw new Error('artifact_not_found');
          const selectedAttempt=url.searchParams.get('attemptId');
          const task=selectedAttempt?store.attempt(current.id,selectedAttempt):current;
          if(task?.artifactCollectionId){
            const owner=store.artifacts.get(task.artifactCollectionId);
            if(owner.runId!==run.id||owner.taskId!==current.id||owner.attemptId!==(selectedAttempt??current.external?.attemptId??current.command?.command.scope.attemptId))throw new Error('artifact_scope_mismatch');
            const view=store.artifacts.view(task.artifactCollectionId),candidate=url.searchParams.get('candidateId');
            const file=view.files.find(f=>candidate?f.candidateId===candidate:f.path==='result.md');
            if(!file)throw new Error('artifact_not_found');
            if(view.expiration)throw new Error('artifact_history_expired');
            if(file.state!=='available')throw new Error('artifact_not_found');
            const data=store.artifacts.read(view.collectionId,file.candidateId);
            const mediaType=artifactMediaType(data);
            if(url.searchParams.get('inline')==='1'){
              if(!mediaType)throw new Error('artifact_preview_unsupported');
              let range;try{range=artifactByteRange(req.headers.range,data.length);}catch{res.writeHead(416,{'Content-Range':`bytes */${data.length}`,'Cache-Control':'no-store'});res.end();return;}
              const payload=range?data.subarray(range.start,range.end+1):data;
              res.writeHead(range?206:200,{'Content-Type':mediaType,'Content-Disposition':'inline','Content-Length':payload.length,'Accept-Ranges':'bytes',...(range?{'Content-Range':`bytes ${range.start}-${range.end}/${data.length}`}:{ }),'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox",'Cache-Control':'no-store'});res.end(payload);return;
            }
            if(url.searchParams.get('preview')==='1'){
              if(mediaType){json(200,{path:file.path,mediaType,bytes:data.length});return;}
              let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(data);if(text.includes('\0'))throw Error();}catch{throw new Error('artifact_preview_unsupported');}
              json(200,{path:file.path,text:text.slice(0,65536),truncated:text.length>65536,bytes:data.length});return;
            }
            const name=encodeURIComponent(file.path.split('/').at(-1)!).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
            res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="artifact"; filename*=UTF-8''${name}`,'Cache-Control':'no-store'});res.end(data);return;
          }
          if (!task?.artifact) throw new Error('artifact_not_found');
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="result.md"', 'Cache-Control': 'no-store' }); res.end(task.artifact.text); return;
        }
      }
      json(404, { error: 'not_found' });
    } catch (error) {
      const code = error instanceof Error && /^[a-z_]{1,80}$/.test(error.message) ? error.message : 'request_failed';
      if (code === 'control_request_conflict') { json(409, {error:code}); return; }
      json(error instanceof HttpError||error instanceof DeviceRegistryError?error.status:error instanceof ControlRejection?403:code==='artifact_history_expired'?410:code==='artifact_object_missing'?404:code==='artifact_upload_unauthorized'?403:code.endsWith('not_found') ? 404 : 400, { error: code });
    }
  });
  const executionGateway = attachExecutionGateway(server,devicePairing,executionDirectory,()=>origin);
  const taskTerminals = createTaskTerminals(store,deviceId=>{
    if (!readWorkerState(inbox).available) return 'worker';
    return deviceId && !executionGateway.online(teamId,deviceId) ? 'device' : null;
  });
  const terminalGateway = attachTerminalGateway(server,devicePairing,()=>origin);
  const engine = new DemoEngine(store,undefined,new ExecutionRouter(teamId,executionDirectory,executionGateway),new ApiExecution(store,teamId,[]));
  protectRunProjection(store);
  server.on('upgrade', (req, socket) => {
    if (!['/terminal','/terminal-device','/execution-link'].includes(req.url ?? '')) socket.destroy();
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;

  async function close() {
    if (stopped) return;
    stopped = true;
    taskTerminals.close();
    terminalGateway.close();
    await workerGateway?.close();
    await executionGateway.close();
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    store.close();
    registryDb.close();
  }
  try {
    workerGateway = await startWorkerGateway({
      ...(config.worker.port !== undefined && {port:config.worker.port}),
      credential:readFileSync(config.worker.credentialFile,'utf8').trim(),
      context:id => id === teamId ? {
        inbox, directory:executionDirectory, gateway:executionGateway,
        authorize:async request => {
          if (request.teamId !== teamId || request.actorId !== ownerSubject) throw new ControlRejection('worker_scope_mismatch');
        },
      } : undefined,
    });
    await new Promise<void>((ready,reject) => { server.once('error',reject); server.listen(config.port,'127.0.0.1',ready); });
    origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
    return {origin,directory,workerGatewayUrl:workerGateway.url,devicePairing,close};
  } catch (error) {
    await close();
    throw error;
  }
}
