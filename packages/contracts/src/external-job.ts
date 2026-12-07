/** Fleet HTTP Job v1 is a gateway protocol, not a claim of native provider compatibility. */
export type JobJson = null | boolean | number | string | JobJson[] | {[key:string]:JobJson};
export interface ExternalJobRequest { protocolVersion:1; requestId:string; capability:string; input:Record<string,JobJson> }
export interface ExternalJobFile { name:string; mediaType:string; bytes:number; downloadPath:string; sha256:string }
export interface ExternalJobSnapshot {
  protocolVersion:1; requestId:string; jobId:string;
  state:'queued'|'running'|'succeeded'|'failed'|'cancelled';
  progress?:{completed:number;total:number}; message?:string;
  result?:{text:string;files:ExternalJobFile[]}; errorCode?:string;
}
export interface ExternalJobClient {
  submit(request:ExternalJobRequest):Promise<ExternalJobSnapshot>;
  lookup(requestId:string):Promise<ExternalJobSnapshot|null>;
  poll(requestId:string,jobId:string):Promise<ExternalJobSnapshot|null>;
  cancel(requestId:string,jobId:string,cancellationId:string):Promise<ExternalJobSnapshot>;
}
export const externalJobLimits={inputBytes:32768,responseBytes:262144,textCharacters:16000,files:8,fileBytes:100*1024*1024} as const;
export function externalJobId(value:unknown):value is string {return typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);}
function object(value:any,allowed:string[]){return value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>allowed.includes(key));}
function text(value:unknown,max:number):value is string {return typeof value==='string'&&value.length<=max&&!value.includes('\0');}
function json(value:unknown,depth=0):value is JobJson {
  if(depth>20)return false;
  if(value===null||typeof value==='boolean')return true;
  if(typeof value==='number')return Number.isFinite(value);
  if(typeof value==='string')return text(value,externalJobLimits.inputBytes);
  if(Array.isArray(value))return value.every(item=>json(item,depth+1));
  return !!value&&typeof value==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(value))&&Object.entries(value).every(([key,item])=>text(key,1024)&&json(item,depth+1));
}
export function parseExternalJobRequest(value:unknown):ExternalJobRequest {
  const v=value as ExternalJobRequest;
  if(!object(v,['protocolVersion','requestId','capability','input'])||v.protocolVersion!==1||!externalJobId(v.requestId)||!externalJobId(v.capability)||!v.input||Array.isArray(v.input)||typeof v.input!=='object'||!json(v.input))throw Error('invalid_external_job_request');
  const serialized=JSON.stringify(v.input);
  let bytes=0;
  for(const character of serialized){
    const point=character.codePointAt(0)!;bytes+=point<0x80?1:point<0x800?2:point<0x10000?3:4;
    if(bytes>externalJobLimits.inputBytes)throw Error('external_job_input_limit');
  }
  return {protocolVersion:1,requestId:v.requestId,capability:v.capability,input:JSON.parse(serialized)};
}
export function parseExternalJobSnapshot(value:unknown,requestId:string,jobId?:string):ExternalJobSnapshot {
  const v=value as ExternalJobSnapshot;
  if(!object(v,['protocolVersion','requestId','jobId','state','progress','message','result','errorCode'])||v.protocolVersion!==1||v.requestId!==requestId||!externalJobId(v.jobId)||(jobId!==undefined&&v.jobId!==jobId)||!['queued','running','succeeded','failed','cancelled'].includes(v.state))throw Error('invalid_external_job_snapshot');
  if(Object.hasOwn(v,'message')&&!text(v.message,2000))throw Error('invalid_external_job_snapshot');
  if(Object.hasOwn(v,'progress')&&(!object(v.progress,['completed','total'])||!Number.isSafeInteger(v.progress?.completed)||!Number.isSafeInteger(v.progress?.total)||v.progress!.total<=0||v.progress!.completed<0||v.progress!.completed>v.progress!.total))throw Error('invalid_external_job_snapshot');
  if(v.state==='succeeded'){
    if(!object(v.result,['text','files'])||!text(v.result?.text,externalJobLimits.textCharacters)||!Array.isArray(v.result.files)||v.result.files.length>externalJobLimits.files||(!v.result.text.trim()&&!v.result.files.length))throw Error('invalid_external_job_result');
    const names=new Set<string>();
    for(const f of v.result.files){
      if(!object(f,['name','mediaType','bytes','downloadPath','sha256'])||typeof f.name!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(f.name)||f.name.includes('..')||names.has(f.name)||typeof f.mediaType!=='string'||!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(f.mediaType)||f.mediaType.length>120||!Number.isSafeInteger(f.bytes)||f.bytes<1||f.bytes>externalJobLimits.fileBytes||typeof f.downloadPath!=='string'||!/^\/files\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.[A-Za-z0-9]+)?$/.test(f.downloadPath)||f.downloadPath.length>512||typeof f.sha256!=='string'||! /^[a-f0-9]{64}$/.test(f.sha256))throw Error('invalid_external_job_file');
      names.add(f.name);
    }
  }else if(Object.hasOwn(v,'result'))throw Error('invalid_external_job_snapshot');
  if(v.state==='failed') {if(typeof v.errorCode!=='string'||!/^[a-z][a-z0-9_]{0,79}$/.test(v.errorCode))throw Error('invalid_external_job_snapshot');}
  else if(Object.hasOwn(v,'errorCode'))throw Error('invalid_external_job_snapshot');
  return JSON.parse(JSON.stringify(v));
}
