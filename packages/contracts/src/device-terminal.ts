import type { AgentKind } from './agent-registration.ts';

// Owner-only terminal transport. The target is a daemon-derived opaque identifier.
export const TERMINAL_PROTOCOL = 'fleet-terminal.v2';
export const TERMINAL_FRAME_BYTES = 128 * 1024;
export const TERMINAL_IMAGE_BYTES = 5 * 1024 * 1024;
export const TERMINAL_IMAGE_CHUNK = 48 * 1024;
export const terminalImageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type TerminalImageType = typeof terminalImageTypes[number];
export type TerminalImageError = 'invalid' | 'limit' | 'write';
export interface TerminalImageChunk {
  type: 'image'; mime: TerminalImageType; size: number; offset: number; data: string;
}
export interface TerminalTopic { title?: string; summary?: string }
export interface TerminalInstance extends TerminalTopic { id: string; number: number }
function terminalTopic(value: TerminalTopic): TerminalTopic {
  const topic: TerminalTopic = {};
  for (const key of ['title','summary'] as const) {
    const text = value[key];
    if (text === undefined) continue;
    if (typeof text !== 'string' || !text.trim() || Array.from(text).length > (key === 'title' ? 100 : 140)
      || /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(text)) throw Error('invalid_terminal_topic');
    topic[key] = text;
  }
  return topic;
}
export function isTerminalAgentKind(kind: unknown): kind is AgentKind {
  return kind === 'claude' || kind === 'codex';
}
export interface TerminalTarget { agentKind?: AgentKind; id: string; registrationId: string; workspaceId: string; unavailable?: 'entry_changed'; instances: TerminalInstance[]; historyCount?: number }
export interface TerminalHistoryEntry extends TerminalInstance { seq:number; startedAt:number; endedAt:number }
export interface TerminalHistoryPage { items:TerminalHistoryEntry[]; next:number|null }
export interface TerminalSnapshot { text:string|null }

export function parseTerminalHistory(value: unknown, detail:boolean):TerminalHistoryPage|TerminalSnapshot {
  if (!value || typeof value !== 'object') throw Error('invalid_terminal_history');
  if (detail) {
    const {text}=value as TerminalSnapshot;
    if (text!==null && (typeof text!=='string' || text.length>32768)) throw Error('invalid_terminal_history');
    return {text};
  }
  const {items,next}=value as TerminalHistoryPage;
  if (!Array.isArray(items) || items.length>25 || !(next===null || Number.isSafeInteger(next)&&next>0))
    throw Error('invalid_terminal_history');
  return {items:items.map(({id,number,startedAt,endedAt,seq,...topic})=>{
    if (!terminalInstance(id) || Math.max(startedAt,endedAt)>8.64e15 || ![number,startedAt,endedAt,seq].every(n=>Number.isSafeInteger(n)&&n>0)) throw Error('invalid_terminal_history');
    return {id,number,startedAt,endedAt,seq,...terminalTopic(topic)};
  }),next};
}
export type TerminalControl = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number } | { type: 'end' } | TerminalImageChunk;
export type TerminalEvent = { type: 'ready'; instance: string; imagePaste?: true } | { type: 'imageAck'; error?: TerminalImageError } | { type: 'output'; data: string } | { type: 'closed'; reason: string };

export function terminalTargetId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function parseTerminalTargets(value: unknown): TerminalTarget[] {
  if (!Array.isArray(value) || value.length > 4096) throw Error('invalid_terminal_catalog');
  const ids = new Set<string>();
  for (const target of value) {
    if (!target || !terminalTargetId(target.id) || ids.has(target.id) ||
      ![target.registrationId, target.workspaceId].every(id => typeof id === 'string' && /^[\w][\w.:-]{0,127}$/.test(id))) throw Error('invalid_terminal_catalog');
    if (target.agentKind !== undefined && !isTerminalAgentKind(target.agentKind)) throw Error('invalid_terminal_catalog');
    if (!Array.isArray(target.instances) || target.instances.length > 32) throw Error('invalid_terminal_catalog');
    if (target.unavailable !== undefined && (target.unavailable !== 'entry_changed' || target.instances.length || target.historyCount !== undefined))
      throw Error('invalid_terminal_catalog');
    const instances = new Set<string>();
    for (const instance of target.instances) {
      if (!terminalInstance(instance?.id) || instances.has(instance.id) || !Number.isSafeInteger(instance.number) || instance.number < 1)
        throw Error('invalid_terminal_catalog');
      instances.add(instance.id);
    }
    if (target.historyCount!==undefined && !(Number.isSafeInteger(target.historyCount)&&target.historyCount>=0)) throw Error('invalid_terminal_catalog');
    ids.add(target.id);
  }
  return value.map((target: TerminalTarget) => ({...(target.agentKind && {agentKind: target.agentKind}), id:target.id, registrationId:target.registrationId, workspaceId:target.workspaceId, ...(target.unavailable && {unavailable:target.unavailable}), ...(target.historyCount!==undefined?{historyCount:target.historyCount}:{}), instances:target.instances.map(({id, number, ...topic}) => ({id, number, ...terminalTopic(topic)}))}));
}

export function parseTerminalControl(raw: unknown): TerminalControl {
  const frame = raw as TerminalControl;
  if (frame?.type === 'end') return {type:'end'};
  if (frame?.type === 'image') {
    const { mime, size, offset, data } = frame;
    if (terminalImageTypes.includes(mime) && Number.isSafeInteger(size) && size > 0 && size <= TERMINAL_IMAGE_BYTES &&
      Number.isSafeInteger(offset) && offset >= 0 && offset < size && offset % TERMINAL_IMAGE_CHUNK === 0 &&
      typeof data === 'string' && data.length === 4 * Math.ceil(Math.min(size - offset, TERMINAL_IMAGE_CHUNK) / 3) &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { type:'image', mime, size, offset, data };
  }
  if (frame?.type === 'input' && typeof frame.data === 'string' && frame.data.length <= 16384) return {type:'input',data:frame.data};
  if (frame?.type === 'resize' && Number.isInteger(frame.cols) && Number.isInteger(frame.rows) &&
    frame.cols >= 2 && frame.cols <= 1000 && frame.rows >= 1 && frame.rows <= 500) return {type:'resize',cols:frame.cols,rows:frame.rows};
  throw Error('invalid_terminal_input');
}

export function terminalInstance(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}
