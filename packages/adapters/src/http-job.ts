import {parseExternalJobRequest,parseExternalJobSnapshot,externalJobId,externalJobLimits} from '@agent-console/contracts';
import type {ExternalJobClient,ExternalJobRequest,ExternalJobSnapshot,ExternalJobFile} from '@agent-console/contracts';

export class HttpJobError extends Error {}
export class HttpJobClient implements ExternalJobClient {
  readonly #base:URL;readonly #token:()=>string|undefined;readonly #timeout:number;
  constructor(config:{baseUrl:string;token?:()=>string|undefined;timeoutMs?:number;allowLoopbackHttp?:boolean}){
    let url:URL;try{url=new URL(config.baseUrl);}catch{throw new HttpJobError('external_endpoint_invalid');}
    const loopback=['127.0.0.1','[::1]'].includes(url.hostname);
    if((url.protocol!=='https:'&&!(config.allowLoopbackHttp&&url.protocol==='http:'&&loopback))||url.username||url.password||url.search||url.hash||!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*\/?$/.test(url.pathname))throw new HttpJobError('external_endpoint_invalid');
    if(!url.pathname.endsWith('/'))url.pathname+='/';
    this.#base=url;this.#token=config.token??(()=>undefined);this.#timeout=config.timeoutMs??15000;
    if(!Number.isSafeInteger(this.#timeout)||this.#timeout<1||this.#timeout>30000)throw new HttpJobError('external_timeout_invalid');
  }
  async #request(path:string,requestId:string,jobId:string|undefined,body?:unknown,idempotencyKey?:string):Promise<ExternalJobSnapshot|null>{
    const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),this.#timeout);timer.unref();
    try{
      const token=this.#token();if(token!==undefined&&(typeof token!=='string'||!token||/[\r\n\0]/.test(token)))throw new HttpJobError('external_credential_unavailable');
      const response=await fetch(new URL(path,this.#base),{method:body===undefined?'GET':'POST',redirect:'manual',signal:abort.signal,headers:{Accept:'application/json',...(body===undefined?{}:{'Content-Type':'application/json'}),...(token?{Authorization:`Bearer ${token}`} :{}),...(idempotencyKey?{'Idempotency-Key':idempotencyKey}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
      if(body===undefined&&response.status===404){await response.body?.cancel();return null;}
      if(response.status>=300&&response.status<400){await response.body?.cancel();throw new HttpJobError('external_redirect_refused');}
      if(!response.ok){await response.body?.cancel();throw new HttpJobError(response.status===401||response.status===403?'external_credential_rejected':'external_http_error');}
      if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'')){await response.body?.cancel();throw new HttpJobError('external_response_invalid');}
      const chunks:Uint8Array[]=[];let bytes=0;
      if(response.body)for await(const chunk of response.body){bytes+=chunk.byteLength;if(bytes>externalJobLimits.responseBytes){abort.abort();throw new HttpJobError('external_response_limit');}chunks.push(chunk);}
      let parsed:unknown;try{parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'));return parseExternalJobSnapshot(parsed,requestId,jobId);}catch{throw new HttpJobError('external_response_invalid');}
    }catch(error){if(error instanceof HttpJobError)throw error;throw new HttpJobError(abort.signal.aborted?'external_request_timeout':'external_unavailable');}
    finally{clearTimeout(timer);}
  }
  /** Download from the fixed gateway only. The archive verifies the final digest. */
  async *download(file:ExternalJobFile):AsyncGenerator<Uint8Array>{
    parseExternalJobSnapshot({protocolVersion:1,requestId:'download',jobId:'download',state:'succeeded',result:{text:'',files:[file]}},'download');
    const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),30000);timer.unref();
    try{
      const token=this.#token();if(token!==undefined&&(typeof token!=='string'||!token||/[\r\n\0]/.test(token)))throw new HttpJobError('external_credential_unavailable');
      const response=await fetch(new URL(file.downloadPath.slice(1),this.#base),{redirect:'manual',signal:abort.signal,headers:{...(token?{Authorization:`Bearer ${token}`}:{})}});
      if(response.status!==200){await response.body?.cancel();throw new HttpJobError(response.status>=300&&response.status<400?'external_redirect_refused':'external_download_failed');}
      const size=response.headers.get('content-length');
      if(size!==null&&(!/^\d+$/.test(size)||Number(size)!==file.bytes)){await response.body?.cancel();throw new HttpJobError('external_download_size_mismatch');}
      let bytes=0;
      if(response.body)for await(const chunk of response.body){bytes+=chunk.byteLength;if(bytes>file.bytes){abort.abort();throw new HttpJobError('external_download_limit');}yield chunk;}
      if(bytes!==file.bytes)throw new HttpJobError('external_download_size_mismatch');
    }catch(error){if(error instanceof HttpJobError)throw error;throw new HttpJobError(abort.signal.aborted?'external_download_timeout':'external_download_failed');}
    finally{abort.abort();clearTimeout(timer);}
  }
  submit(request:ExternalJobRequest){const valid=parseExternalJobRequest(request);return this.#request('jobs',valid.requestId,undefined,valid,valid.requestId) as Promise<ExternalJobSnapshot>;}
  lookup(requestId:string){if(!externalJobId(requestId))throw new HttpJobError('external_reference_invalid');return this.#request(`requests/${requestId}`,requestId,undefined);}
  poll(requestId:string,jobId:string){if(!externalJobId(requestId)||!externalJobId(jobId))throw new HttpJobError('external_reference_invalid');return this.#request(`jobs/${jobId}`,requestId,jobId);}
  cancel(requestId:string,jobId:string,cancellationId:string){if(!externalJobId(requestId)||!externalJobId(jobId)||!externalJobId(cancellationId))throw new HttpJobError('external_reference_invalid');return this.#request(`jobs/${jobId}/cancel`,requestId,jobId,{protocolVersion:1,requestId,cancellationId},cancellationId) as Promise<ExternalJobSnapshot>;}
}
