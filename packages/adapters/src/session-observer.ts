import {directoryIdentity,withinObservationRoot,checkObservationRoots,observationTitle} from './observation-scope.ts';
import type {ObservationRoot} from './observation-scope.ts';
export {directoryIdentity,withinObservationRoot} from './observation-scope.ts';
export type {ObservationRoot} from './observation-scope.ts';
import {readCodexObservation,parseCodexObservation} from './codex-session-observer.ts';
import type {CodexObservationEndpoint} from './codex-session-observer.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { NativeCommand, ObservationResult, ObservedSession, AgentKind } from '@agent-console/contracts';

const execute = promisify(execFile);
const MAX_BYTES = 1024 * 1024, MAX_SESSIONS = 1000;
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const processStates = new Set(['busy','waiting','idle']), turnStates = new Set(['working','blocked','done','failed','stopped']);
function state(row: Record<string, unknown>): Pick<ObservedSession, 'state' | 'processState' | 'turnState'> {
  const processState = typeof row.status === 'string' && processStates.has(row.status) ? row.status as ObservedSession['processState'] : null;
  const turnState = typeof row.state === 'string' && turnStates.has(row.state) ? row.state as ObservedSession['turnState'] : null;
  let value: ObservedSession['state'] = 'unknown';
  if (row.status !== undefined && processState === null || row.state !== undefined && turnState === null) return {state:value, processState, turnState};
  if (processState === 'busy') value = 'running';
  else if (processState === 'waiting' || turnState === 'blocked') value = ['permission prompt','sandbox request'].includes(String(row.waitingFor)) ? 'awaiting_approval' : 'waiting_user';
  else if (turnState === 'working') value = 'working';
  else if (turnState === 'done') value = 'completed';
  else if (turnState === 'failed' || turnState === 'stopped') value = turnState;
  else if (processState === 'idle') value = 'idle';
  return {state:value, processState, turnState};
}

/** Reads filesystem metadata only, never transcripts. No native cwd or raw fields escape. */
export function parseClaudeObservation(stdout: string, roots: readonly ObservationRoot[], includeTitles: boolean): ObservedSession[] {
  if (Buffer.byteLength(stdout) > MAX_BYTES) throw new Error('observation_output_limit');
  let rows: unknown;
  try { rows = JSON.parse(stdout); } catch { throw new Error('observation_schema_unsupported'); }
  if (!Array.isArray(rows)) throw new Error('observation_schema_unsupported');
  if (rows.length > MAX_SESSIONS) throw new Error('observation_output_limit');
  checkObservationRoots(roots);
  const orderedRoots=[...roots].sort((a,b) => b.directory.length - a.directory.length || a.workspaceId.localeCompare(b.workspaceId));
  const sessions: ObservedSession[] = [], ids = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.cwd !== 'string' || !isAbsolute(row.cwd) || row.cwd.includes('\0')) throw new Error('observation_schema_unsupported');
    let cwd: string;
    try { cwd = realpathSync(row.cwd); } catch { continue; }
    const root = orderedRoots.find(r => withinObservationRoot(r.directory, cwd));
    if (!root) continue;
    if (!['interactive','background'].includes(row.kind) || !Number.isSafeInteger(row.startedAt) || row.startedAt < 0 || row.startedAt > 8640000000000000) throw new Error('observation_schema_unsupported');
    const id = row.kind === 'background' ? row.id : row.sessionId;
    if (!identifier(id)) throw new Error('observation_identity_unavailable');
    const sourceSessionId = `${row.kind}:${id}`;
    if (ids.has(sourceSessionId)) throw new Error('observation_duplicate_session');
    ids.add(sourceSessionId);
    const name = includeTitles && typeof row.name === 'string' ? Array.from(row.name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim()).slice(0,160).join('') : '';
    sessions.push({ sourceSessionId, nativeSessionId: identifier(row.sessionId) ? row.sessionId : null, workspaceId: root.workspaceId, name: name || 'Claude Code 会话', kind: row.kind, ...state(row), startedAt: new Date(row.startedAt).toISOString(), lastActivityAt: null });
  }
  checkObservationRoots(roots);
  return sessions.sort((a,b) => a.sourceSessionId.localeCompare(b.sourceSessionId));
}

export interface SessionObserverInput { kind: AgentKind; command: NativeCommand; roots: readonly ObservationRoot[]; includeTitles: boolean; signal: AbortSignal; codexEndpoint?:CodexObservationEndpoint }
/** Observation only; neither provider may start or resume a native session. */
export async function observeAgentSessions(input: SessionObserverInput): Promise<ObservationResult> {
  const fail = (health: 'error' | 'unsupported', diagnostic: string): ObservationResult => ({health,diagnostic,capturedAt:new Date().toISOString()});
  if (input.kind === 'codex') {
    if(!input.codexEndpoint)return fail('unsupported','native_live_observation_unavailable');
    try{checkObservationRoots(input.roots);const rows=await readCodexObservation(input.codexEndpoint,input.signal);return {health:'ok',diagnostic:null,capturedAt:new Date().toISOString(),sessions:parseCodexObservation(rows,input.roots,input.includeTitles)};}
    catch(error){const code=error instanceof Error?error.message:'';return fail('error',input.signal.aborted?'observation_cancelled':/^observation_[a-z_]+$/.test(code)?code:'observation_source_unavailable');}
  }
  if (!isAbsolute(input.command.file) || input.command.args.length > 1 || input.command.args.length === 1 && (!isAbsolute(input.command.args[0]!) || !/\.[cm]?js$/i.test(input.command.args[0]!))) return fail('unsupported','observation_command_prefix_unsupported');
  if (input.signal.aborted) return fail('error','observation_cancelled');
  try {
    checkObservationRoots(input.roots);
    const result = await execute(input.command.file, [...input.command.args, 'agents', '--json', '--all'], { encoding:'utf8', shell:false, windowsHide:true, timeout:10000, maxBuffer:MAX_BYTES, killSignal:'SIGKILL', signal:input.signal });
    const sessions = parseClaudeObservation(result.stdout,input.roots,input.includeTitles);
    return {health:'ok',diagnostic:null,capturedAt:new Date().toISOString(),sessions};
  } catch (error) {
    const e = error as NodeJS.ErrnoException & {killed?: boolean};
    if (input.signal.aborted) return fail('error','observation_cancelled');
    const known = new Set(['observation_root_changed','observation_scope_invalid','observation_output_limit','observation_schema_unsupported','observation_identity_unavailable','observation_duplicate_session']);
    return fail('error', known.has(e.message) ? e.message : e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'observation_output_limit' : e.killed ? 'observation_timeout' : 'observation_source_unavailable');
  }
}
