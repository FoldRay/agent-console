import { HostControlError } from './host-control.ts';

export interface ObservationEnable {
  registrationId: string;
  agentRevision: number;
  expectedRevision: number;
  workspaceIds: string[];
  includeTitles: boolean;
  codexSocketPath?: string;
  codexHooks?: boolean;
}
export interface ObservedSession {
  sourceSessionId: string;
  nativeSessionId: string | null;
  workspaceId: string;
  name: string;
  kind: 'interactive' | 'background';
  state: 'running' | 'working' | 'awaiting_approval' | 'waiting_user' | 'idle' | 'completed' | 'failed' | 'stopped' | 'unknown';
  processState: 'busy' | 'waiting' | 'idle' | null;
  turnState: 'working' | 'blocked' | 'done' | 'failed' | 'stopped' | null;
  startedAt: string;
  lastActivityAt: null;
}
export type ObservationResult =
  | { health: 'ok'; diagnostic: null; capturedAt: string; sessions: ObservedSession[] }
  | { health: 'error' | 'unsupported'; diagnostic: string; capturedAt: string };

export function parseObservationEnable(value: unknown): ObservationEnable {
  const r = value as ObservationEnable;
  const validId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).filter(key=>key!=='codexSocketPath'&&key!=='codexHooks').sort().join() !== 'agentRevision,expectedRevision,includeTitles,registrationId,workspaceIds' ||
    !validId(r.registrationId) || !Number.isSafeInteger(r.agentRevision) || r.agentRevision < 1 || !Number.isSafeInteger(r.expectedRevision) || r.expectedRevision < 0 ||
    !Array.isArray(r.workspaceIds) || r.workspaceIds.length < 1 || r.workspaceIds.length > 64 || r.workspaceIds.some(id => !validId(id)) || typeof r.includeTitles !== 'boolean'||Object.hasOwn(r,'codexSocketPath')&&(typeof r.codexSocketPath!=='string'||!/^\/.+/.test(r.codexSocketPath)||r.codexSocketPath.length>4096||/[\x00-\x1f\x7f]/.test(r.codexSocketPath))) throw new HostControlError('invalid_observation_input');
  if(r.codexHooks!==undefined&&r.codexHooks!==true||r.codexHooks&&r.codexSocketPath)throw new HostControlError('invalid_observation_input');
  return { registrationId: r.registrationId, agentRevision: r.agentRevision, expectedRevision: r.expectedRevision, includeTitles: r.includeTitles, workspaceIds: [...new Set(r.workspaceIds)].sort(),...(r.codexHooks?{codexHooks:true}:{}),...(r.codexSocketPath?{codexSocketPath:r.codexSocketPath}:{}) };
}
