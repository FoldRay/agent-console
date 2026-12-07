import { dispatchRunControl, recoverRunControl } from '@agent-console/orchestration/runtime/run-commands';
import { readFileSync } from 'node:fs';
import { WorkerGatewayClient } from '@agent-console/orchestration/runtime/worker-gateway-client';
import { ExecutionRouter } from '@agent-console/orchestration/runtime/execution-router';
import { startWorker } from '../../src/index.ts';
import { DemoStore } from '@agent-console/orchestration/runtime/demo-store';
import { DemoEngine } from '@agent-console/orchestration/runtime/demo-engine';
import { fenceEngineRpc } from '@agent-console/orchestration/runtime/worker-fence';
import { ControlRejection } from '@agent-console/orchestration';

const store=new DemoStore(process.argv[2]);
const gatewayConfig=process.argv[4]?JSON.parse(readFileSync(process.argv[4],'utf8')):null;let client;
const teamId=gatewayConfig?.teamId??'local';
const worker=startWorker({teamId,store,owner:process.argv[3],leaseMs:1000,tickMs:20,
 createEngine:(inbox,lease)=>{
  if(gatewayConfig){client=new WorkerGatewayClient({...gatewayConfig,credential:()=>gatewayConfig.credential,teamId,lease});return new DemoEngine(store,fenceEngineRpc(inbox,lease,client.rpc),new ExecutionRouter(teamId,client.directory,client.gateway));}
  return new DemoEngine(store,fenceEngineRpc(inbox,lease,{online:()=>false,call:async()=>{throw Error('unexpected_native_call');}}));
 },
 authorize:request=>client?.authorize(request.id),
 recover:(request,engine,authorize)=>recoverRunControl(engine,request,authorize),
 refresh:()=>client?.refresh(),
 handle:(request,engine)=>{
  if(request.actorId.startsWith('service:')||request.operation==='run.create'&&(request.payload.workflow||request.payload.workflowId)||['run.decide','supervisor.create','supervisor.control'].includes(request.operation))return dispatchRunControl(engine,request);
  if(request.actorId.startsWith('service:')||request.operation==='run.create')return {id:store.create(request.requestId,request.payload).id};
  if(request.operation==='run.cancel'){
   const run=store.get(request.payload.runId);run.cancelRequested=true;store.save(run,'run.cancel_requested');return {accepted:true};
  }
  throw new ControlRejection('unsupported_fixture_control');
 },
 onError:code=>{if(process.connected)process.send({type:'worker.error',code});},
});
process.send({type:'worker.ready',...worker.status});
let stopping=false;
process.on('message',async message=>{
 if(message==='pause'||message==='pause-with-lock'){
  if(store.db.isTransaction)throw Error('fixture_transaction_open');
  if(message==='pause-with-lock')store.db.exec('BEGIN IMMEDIATE');
  process.send({type:'worker.pausing',writeLock:store.db.isTransaction});
  process.kill(process.pid,'SIGSTOP');
  if(message==='pause-with-lock')store.db.exec('ROLLBACK');
  return;
 }
 if(message==='status')process.send({type:'worker.status',...worker.status});
 if(message==='stop'&&!stopping){stopping=true;await worker.close();store.close();process.send({type:'worker.stopped'});process.disconnect();}
});
