import { terminalInstance, terminalTargetId } from '@agent-console/contracts';
import type { DeviceSummary, TerminalTarget } from '@agent-console/contracts';
import { readEdit, persistEdit } from './draft-storage';

export type TerminalWorkspace = Omit<TerminalTarget, 'instances'|'historyCount'>;
export function terminalAgentName(target: TerminalWorkspace) {
  if (!target.agentKind) return '';
  return target.agentKind === 'codex' ? 'Codex CLI' : 'Claude Code';
}
export const supportsTerminals=(device:DeviceSummary)=>device.platform!=='win32' && Date.parse(device.expiresAt)>Date.now();

export interface TerminalLaunch {
  key:string;
  deviceId:string;
  target:TerminalWorkspace;
}

export interface SavedTerminal { deviceId: string; target: TerminalWorkspace; instance: string }

export function savedTerminals(): SavedTerminal[] {
  try {
    const current = readEdit('open-terminals');
    const items = current ? JSON.parse(current) : [JSON.parse(readEdit('active-terminal') ?? 'null')];
    return Array.isArray(items) ? items.filter(item => item && typeof item.deviceId === 'string'
      && terminalTargetId(item.target?.id) && terminalInstance(item.instance)) : [];
  } catch { return []; }
}

export function rememberTerminals(deviceId: string, panels: SavedTerminal[]) {
  const others = savedTerminals().filter(item => item.deviceId !== deviceId);
  persistEdit('open-terminals', JSON.stringify([...others,...panels]));
}
