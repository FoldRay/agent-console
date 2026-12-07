import type {ExternalJobClient} from '@agent-console/contracts';
import {ExternalJobStore} from './external-job-store.ts';
import type {ExternalCapabilityRef} from './external-job-store.ts';

/** One bounded HTTP operation per claimed job; scheduling/Task archival belongs to the caller. */
export class ExternalJobRunner {
  readonly #store:ExternalJobStore;readonly #client:(capability:ExternalCapabilityRef)=>ExternalJobClient;
  readonly #now:()=>number;
  constructor(store:ExternalJobStore,client:(capability:ExternalCapabilityRef)=>ExternalJobClient,now:()=>number=Date.now){this.#store=store;this.#client=client;this.#now=now;}
  async step(id:string):Promise<boolean>{
    const claim=this.#store.claim(id,this.#now());if(!claim)return false;
    try{
      const client=this.#client(claim.job.capability),job=claim.job;
      const result=await (claim.operation==='submit'?client.submit(job.request):claim.operation==='lookup'?client.lookup(job.request.requestId):claim.operation==='cancel'?client.cancel(job.request.requestId,job.jobId!,job.cancellationId):client.poll(job.request.requestId,job.jobId!));
      return this.#store.finish(claim,result,null,this.#now());
    }catch(error){return this.#store.finish(claim,null,error instanceof Error?error.message:'external_unavailable',this.#now());}
  }
}
