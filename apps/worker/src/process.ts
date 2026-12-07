import {parseNodeHistoryRetention} from '@agent-console/orchestration/runtime/node-history-retention';
import {parseNodeArtifactRetention} from '@agent-console/orchestration/runtime/node-artifact-retention';
import {parseEventRetention} from '@agent-console/orchestration/runtime/event-retention';
import type {EventRetentionPolicy} from '@agent-console/orchestration/runtime/event-retention';
import {parseArtifactRetention} from '@agent-console/orchestration/runtime/artifact-retention';
import type {ArtifactRetentionPolicy} from '@agent-console/orchestration/runtime/artifact-retention';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DemoStore } from '@agent-console/orchestration/runtime/demo-store';
import { DemoEngine } from '@agent-console/orchestration/runtime/demo-engine';
import { ExecutionRouter } from '@agent-console/orchestration/runtime/execution-router';
import { ApiExecution, validateApiEndpoints } from '@agent-console/orchestration/runtime/api-execution';
import type { ApiEndpointConfig } from '@agent-console/orchestration/runtime/api-execution';
import { WorkerGatewayClient } from '@agent-console/orchestration/runtime/worker-gateway-client';
import { fenceEngineRpc, fenceExecutionGateway } from '@agent-console/orchestration/runtime/worker-fence';
import { dispatchRunControl, recoverRunControl } from '@agent-console/orchestration/runtime/run-commands';
import { startWorker } from './index.ts';

export interface WorkerProcessConfig {
  nodeHistoryRetention?:ArtifactRetentionPolicy;
  nodeArtifactRetention?:ArtifactRetentionPolicy;
  artifactRetention?:ArtifactRetentionPolicy;
  eventRetention?:EventRetentionPolicy;
  teamId:string;directory:string;gatewayUrl:string;gatewayCredentialFile:string;
  apiEndpoints?:ApiEndpointConfig[];
}
export function validateWorkerConfig(value: unknown): WorkerProcessConfig {
  const config=value as WorkerProcessConfig;
  if(!config||typeof config!=='object'||Array.isArray(config)||Object.keys(config).some(key=>!['teamId','directory','gatewayUrl','gatewayCredentialFile','apiEndpoints','artifactRetention','eventRetention','nodeArtifactRetention','nodeHistoryRetention'].includes(key))
    ||typeof config.teamId!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(config.teamId)
    ||typeof config.directory!=='string'||!isAbsolute(config.directory)||typeof config.gatewayCredentialFile!=='string'||!isAbsolute(config.gatewayCredentialFile)||typeof config.gatewayUrl!=='string')throw Error('invalid_worker_config');
  const url=new URL(config.gatewayUrl);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.pathname!=='/worker'||url.username||url.password||url.hash||url.search)throw Error('invalid_worker_gateway_url');
  parseNodeHistoryRetention(config.nodeHistoryRetention);
  parseNodeArtifactRetention(config.nodeArtifactRetention);
  parseArtifactRetention(config.artifactRetention);
  parseEventRetention(config.eventRetention);
  validateApiEndpoints(config.apiEndpoints,[config.teamId]);
  return config;
}
function readCredential(path: string) {
  const stat=statSync(path);if(!stat.isFile()||stat.size>4096)throw Error('invalid_worker_credential');
  const value=readFileSync(path,'utf8').trim();if(!/^[A-Za-z0-9_-]{43}$/.test(value))throw Error('invalid_worker_credential');return value;
}
export function startConfiguredWorker(value: unknown, onError: (code:string)=>void) {
  const config=validateWorkerConfig(value),path=join(config.directory,'platform.sqlite');
  readCredential(config.gatewayCredentialFile);
  // Refuse a wrong team's directory before constructors can initialize or migrate any domain data.
  const check=new DatabaseSync(path,{readOnly:true});
  try {
    if(check.prepare('SELECT team_id FROM orchestration_database_scope WHERE singleton=1').get()?.team_id!==config.teamId)throw Error('worker_database_scope_mismatch');
  } finally { check.close(); }
  const store=new DemoStore(path);
  let client:WorkerGatewayClient;
  try {
    const worker=startWorker({teamId:config.teamId,store,onError,...(config.nodeHistoryRetention?{nodeHistoryRetention:config.nodeHistoryRetention}:{}),...(config.nodeArtifactRetention?{nodeArtifactRetention:config.nodeArtifactRetention}:{}),...(config.eventRetention?{eventRetention:config.eventRetention}:{}),...(config.artifactRetention?{artifactRetention:config.artifactRetention}:{}),
      createEngine:(inbox,lease)=>{
        client=new WorkerGatewayClient({url:config.gatewayUrl,teamId:config.teamId,lease,credential:()=>readCredential(config.gatewayCredentialFile)});
        return new DemoEngine(store,fenceEngineRpc(inbox,lease,client.rpc),new ExecutionRouter(config.teamId,client.directory,fenceExecutionGateway(inbox,lease,client.gateway)),new ApiExecution(store,config.teamId,config.apiEndpoints??[]));
      },
      authorize:request=>client.authorize(request.id),refresh:()=>client.refresh(),handle:(request,engine)=>dispatchRunControl(engine,request),recover:(request,engine,authorize)=>recoverRunControl(engine,request,authorize),
    });
    let closed=false;
    return {get status(){return worker.status;},async close(){if(closed)return;closed=true;await worker.close();store.close();}};
  } catch(error) {store.close();throw error;}
}

// Node 24.0 and 24.1 predate import.meta.main. Resolve the release symlink there as well.
if(import.meta.main ?? (process.argv[1] !== undefined && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url)){
  let app:ReturnType<typeof startConfiguredWorker>|undefined,stopping=false;
  const stop=(code=0)=>{
    if(stopping)return;stopping=true;
    const deadline=setTimeout(()=>process.exit(1),60000);deadline.unref();
    void app?.close().then(()=>{clearTimeout(deadline);process.exit(code);});
  };
  try{
    if(process.argv.length!==3)throw Error('worker_config_required');
    const config=validateWorkerConfig(JSON.parse(readFileSync(process.argv[2]!,'utf8')));
    app=startConfiguredWorker(config,code=>{
      process.stderr.write(JSON.stringify({type:'worker.error',code})+'\n');
      if(code==='worker_lease_lost')stop(1);
    });
    const ready={type:'worker.ready',teamId:config.teamId,...app.status};
    process.stdout.write(JSON.stringify(ready)+'\n');process.send?.(ready);
    process.on('SIGTERM',()=>stop());process.on('SIGINT',()=>stop());
    if(process.send)process.once('disconnect',()=>stop());
    if(process.send)process.on('message',message=>{if(message==='stop')stop();});
  }catch(error){
    const code=error instanceof Error&&/^[a-z_]{1,80}$/.test(error.message)?error.message:'worker_start_failed';
    process.stderr.write(JSON.stringify({type:'worker.error',code})+'\n');process.exitCode=1;
  }
}
