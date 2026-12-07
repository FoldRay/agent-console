import { HostControlError } from './host-control.ts';
export const codexObservationHookEvents = ['SessionStart','SessionEnd','UserPromptSubmit','PreToolUse','PostToolUse','PermissionRequest','PreCompact','PostCompact','Stop','Interrupt'] as const;
export interface CodexObservationHook {
  sessionId:string; cwd:string; event:typeof codexObservationHookEvents[number]; turnId:string|null; source:string|null;
}
/** Strip native prompt, transcript and tool content before local IPC. */
export function sanitizeCodexObservationHook(value:unknown):CodexObservationHook {
  const r=value as Record<string,unknown>;
  const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
  if(!r||typeof r!=='object'||Array.isArray(r)||!id(r.session_id)||typeof r.cwd!=='string'||!(/^\/.+/.test(r.cwd)||/^[A-Za-z]:[\\/].+/.test(r.cwd)||/^\\\\[^\\]+\\[^\\]+/.test(r.cwd))||r.cwd.length>4096||/[\x00-\x1f\x7f]/.test(r.cwd)||!codexObservationHookEvents.includes(r.hook_event_name as never)||r.turn_id!=null&&!id(r.turn_id))throw new HostControlError('invalid_observation_hook');
  return {sessionId:r.session_id,cwd:r.cwd,event:r.hook_event_name as CodexObservationHook['event'],turnId:r.turn_id as string??null,source:['startup','resume','clear','compact'].includes(String(r.source))?String(r.source):null};
}
export function parseCodexObservationHook(value:unknown):CodexObservationHook {
  const r=value as CodexObservationHook;
  if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join()!=='cwd,event,sessionId,source,turnId')throw new HostControlError('invalid_observation_hook');
  const parsed=sanitizeCodexObservationHook({session_id:r.sessionId,cwd:r.cwd,hook_event_name:r.event,turn_id:r.turnId,source:r.source});
  if(parsed.source!==r.source||parsed.turnId!==r.turnId)throw new HostControlError('invalid_observation_hook');
  return parsed;
}
