import {readFileSync,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {HttpJobClient} from '@agent-console/adapters';
import {apiReferenceId,skillContext} from '@agent-console/contracts';
import type {ApiNodeSnapshot} from '@agent-console/contracts';
import {ExternalJobStore} from './external-job-store.ts';
import {ExternalJobRunner} from './external-job-runner.ts';
import {terminal} from './demo-store.ts';
import type {DemoStore,DemoTask,DemoRun} from './demo-store.ts';
import {archivedFileContext} from './task-artifacts.ts';
import {archiveApiResult} from './api-artifacts.ts';
import {parentIndexes} from '@agent-console/workflow';

export interface ApiEndpointConfig {teamId:string;id:string;revision:number;baseUrl:string;credentialFile?:string;allowLoopbackHttp?:boolean}
export function validateApiEndpoints(value:unknown,teams:string[],production=false):ApiEndpointConfig[]{
 if(value===undefined)return [];
 if(!Array.isArray(value)||value.length>64)throw Error('invalid_api_endpoints');
 const keys=new Set<string>();
 return value.map(endpoint=>{
  if(!endpoint||typeof endpoint!=='object'||Array.isArray(endpoint)||Object.keys(endpoint).some(k=>!['teamId','id','revision','baseUrl','credentialFile','allowLoopbackHttp'].includes(k))||!teams.includes(endpoint.teamId)||!apiReferenceId(endpoint.id)||!Number.isSafeInteger(endpoint.revision)||endpoint.revision<1||endpoint.revision>1000000||(endpoint.credentialFile!==undefined&&(typeof endpoint.credentialFile!=='string'||!isAbsolute(endpoint.credentialFile)))||(endpoint.allowLoopbackHttp!==undefined&&typeof endpoint.allowLoopbackHttp!=='boolean')||(production&&endpoint.allowLoopbackHttp))throw Error('invalid_api_endpoint');
  const key=JSON.stringify([endpoint.teamId,endpoint.id,endpoint.revision]);if(keys.has(key))throw Error('duplicate_api_endpoint');keys.add(key);
  new HttpJobClient({baseUrl:endpoint.baseUrl,...(endpoint.allowLoopbackHttp?{allowLoopbackHttp:true}:{})});
  return {...endpoint};
 });
}
export class ApiExecution {
 readonly jobs:ExternalJobStore;readonly #store:DemoStore;readonly #clients=new Map<string,HttpJobClient>();readonly #runner:ExternalJobRunner;readonly #now:()=>number;
 constructor(store:DemoStore,teamId:string,endpoints:ApiEndpointConfig[]=[],now:()=>number=Date.now){
  this.#now=now;
  this.#store=store;this.jobs=new ExternalJobStore(store.db,teamId);
  const selected=endpoints.filter(e=>e.teamId===teamId);
  for(const endpoint of selected){
   if(!apiReferenceId(endpoint.id)||!Number.isSafeInteger(endpoint.revision)||endpoint.revision<1)throw Error('invalid_api_endpoint');
   const key=`${endpoint.id}@${endpoint.revision}`;if(this.#clients.has(key))throw Error('duplicate_api_endpoint');
   const client=new HttpJobClient({baseUrl:endpoint.baseUrl,...(endpoint.allowLoopbackHttp?{allowLoopbackHttp:true}:{}),token:()=>{
    if(!endpoint.credentialFile)return undefined;
    const stat=statSync(endpoint.credentialFile);if(!stat.isFile()||stat.size>4096)throw Error('external_credential_unavailable');
    return readFileSync(endpoint.credentialFile,'utf8').trim();
   }});this.#clients.set(key,client);
  }
  store.catalog.bindApiEndpoints(selected.map(e=>({id:e.id,revision:e.revision,baseUrl:new URL(e.baseUrl).href.replace(/\/?$/,'/')})));
  this.#runner=new ExternalJobRunner(this.jobs,ref=>{
   const definition=store.catalog.version('capabilities',ref.id,ref.revision).definition;
   const client=this.#clients.get(`${definition.endpoint.id}@${definition.endpoint.revision}`);if(!client)throw Error('external_endpoint_unavailable');return client;
  },now);
 }
 ready(api:ApiNodeSnapshot){return this.#clients.has(`${api.definition.endpoint.id}@${api.definition.endpoint.revision}`);}
 cancel(run:DemoRun){for(const task of run.tasks)if(task.node.api&&task.external?.requestId&&!terminal.has(task.state))this.jobs.cancel(task.external.requestId,this.#now());}
 projection(task:DemoTask){
  if(!task.external?.requestId)return null;
  const job=this.jobs.get(task.external.requestId);
  return {requestId:job.id,attemptId:job.attemptId,jobId:job.jobId,state:job.state,cancelRequested:job.cancelRequested,submitted:job.submitted,observedAt:job.observedAt!==undefined?new Date(job.observedAt).toISOString():null,error:job.error,progress:job.snapshot?.progress??null,message:job.snapshot?.message??null,events:this.jobs.events(job.id)};
 }
 async tick(canDispatch:(run:DemoRun)=>boolean){
  let occupied=[...this.#store.runs.values()].flatMap(run=>run.tasks).filter(t=>t.node.api&&t.external&&!terminal.has(t.state)).length;
  const work:Promise<void>[]=[];
  for(const run of this.#store.runs.values())for(const task of run.tasks){
   if(!task.node.api||terminal.has(task.state))continue;
   if(task.external&&!run.cancelRequested&&!canDispatch(run)&&(!task.external.requestId||!this.jobs.get(task.external.requestId).submitted))continue;
   if(!task.external){
    if(run.cancelRequested){task.state='cancelled';this.#store.save(run,'api.cancelled_before_start');continue;}
    if(!canDispatch(run)||occupied>=4)continue;
    const parents=run.kind==='workflow'?parentIndexes(run.workflow,run.tasks.indexOf(task)).map(i=>run.tasks[i]!):(task.inputTaskIds??[]).map(id=>run.tasks.find(t=>t.id===id)!).filter(Boolean);
    if(!parents.every(p=>p.state==='succeeded'))continue;
    if(!this.ready(task.node.api)){if(task.error!=='api_endpoint_unavailable'){task.error='api_endpoint_unavailable';this.#store.save(run);}continue;}
    const prompt=task.node.prompt+skillContext(task.node.skills);
    const context={parents:parents.map(p=>({taskId:p.id,name:p.node.name,text:p.artifact?.text.slice(0,Math.floor(16000/Math.max(1,parents.length)))??'',files:archivedFileContext(this.#store,p)}))};
    task.input=JSON.stringify({prompt,parameters:task.node.api.parameters,context});
    task.external={attemptId:randomUUID(),deadline:this.#now()+task.node.api.definition.maxMinutes*60000};task.waitReason=null;task.state='dispatching';task.error=null;this.#store.save(run,'api.prepared');occupied++;
   }
   work.push(this.advance(run,task));
  }
  const failed = (await Promise.allSettled(work)).find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
 }
 private async advance(run:DemoRun,task:DemoTask){
  const api=task.node.api!,binding=task.external!;
  try{
   if(!binding.requestId){
    const existing=this.jobs.findAttempt(task.id,binding.attemptId);
    if(!existing&&(run.cancelRequested||binding.deadline<=this.#now())){task.state=run.cancelRequested?'cancelled':'failed';task.error=run.cancelRequested?null:'external_deadline_expired';this.#store.save(run);return;}
    const job=this.jobs.create({runId:run.id,taskId:task.id,attemptId:binding.attemptId,capability:{id:api.id,revision:api.revision,endpointId:api.definition.endpoint.id,remoteCapability:api.definition.remoteCapability},input:JSON.parse(task.input!),deadline:binding.deadline},this.#now());
    binding.requestId=job.id;this.#store.save(run,'api.request_bound');
   }
   if(run.cancelRequested)this.jobs.cancel(binding.requestId,this.#now());
   await this.#runner.step(binding.requestId);
   if(run.cancelRequested)this.jobs.cancel(binding.requestId,this.#now());
   const job=this.jobs.get(binding.requestId),before=JSON.stringify([task.state,task.error,task.observedAt]);
   if(job.observedAt!==undefined)task.observedAt=new Date(job.observedAt).toISOString();if(job.state!=='succeeded')task.error=job.error;
   if(job.state==='succeeded'){
    await archiveApiResult(this.#store,run,task,job.snapshot!,this.#clients.get(`${api.definition.endpoint.id}@${api.definition.endpoint.revision}`),this.#now);return;
   }else if(job.state==='failed'){task.state='failed';task.error=job.snapshot?.errorCode??job.error??'external_job_failed';}
   else task.state=job.state;
   if(before!==JSON.stringify([task.state,task.error,task.observedAt]))this.#store.save(run,`api.${task.state}`);
  }catch(error){
   const code=error instanceof Error&&/^(invalid_external_job_request|external_job_input_limit|external_job_input_invalid)$/.test(error.message)?error.message:'external_unavailable';
   if(!binding.requestId&&code!=='external_unavailable'){task.state='failed';task.error=code;this.#store.save(run,'api.input_rejected');}
   else if(task.error!==code){task.error=code;task.state=binding.requestId?'unknown':task.state;this.#store.save(run,'api.unconfirmed');}
  }
 }
}
