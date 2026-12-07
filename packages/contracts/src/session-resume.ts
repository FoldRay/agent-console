import {HostControlError} from './host-control.ts';
/** Only constructed from a prior, owned execution; not a request to discover local sessions. */
export interface SessionResume { priorAttemptId: string; nativeSessionId: string }
export function parseSessionResume(value: unknown): SessionResume {
 const r=value as SessionResume;
 if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).length!==2||
  typeof r.priorAttemptId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(r.priorAttemptId)||
  typeof r.nativeSessionId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(r.nativeSessionId))throw new HostControlError('invalid_session_resume');
 return {priorAttemptId:r.priorAttemptId,nativeSessionId:r.nativeSessionId};
}
