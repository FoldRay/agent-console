import type { ServiceCaller } from '@agent-console/contracts';
import type { ControlRequest } from '../control-inbox.ts';
import { ControlRejection } from '../control-inbox.ts';

/** A server-prepared grant contains public identity metadata, never the API token. */
export function serviceControl(request: ControlRequest): {payload:any; accountId:string; accountRevision:number; caller?:ServiceCaller} {
  const {payload}=request;
  if (!payload || typeof payload!=='object' || Array.isArray(payload)) throw new ControlRejection('invalid_service_control');
  const {service,...body}=payload as any;
  if (!service || typeof service!=='object' || typeof service.accountId!=='string' || !/^[a-f0-9-]{36}$/.test(service.accountId) || request.actorId!==`service:${service.accountId}` || !Number.isSafeInteger(service.accountRevision) || service.accountRevision<1) throw new ControlRejection('invalid_service_control');
  if (request.operation==='run.cancel') {
    if(Object.keys(service).sort().join()!=='accountId,accountRevision')throw new ControlRejection('invalid_service_control');
    return {payload:body,accountId:service.accountId,accountRevision:service.accountRevision};
  }
  if (!['run.create','supervisor.create'].includes(request.operation) || Object.keys(service).sort().join()!=='accountId,accountRevision,caller')throw new ControlRejection('invalid_service_control');
  const caller=service.caller;
  if (!caller || Object.keys(caller).sort().join()!=='id,kind,name,requestId' || caller.kind!=='service' || caller.id!==service.accountId || typeof caller.name!=='string' || !caller.name.trim() || caller.name.length>80 || caller.requestId!==body.requestId) throw new ControlRejection('invalid_service_control');
  return {payload:body,accountId:service.accountId,accountRevision:service.accountRevision,caller};
}
