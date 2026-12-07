import {parseArtifactTransfer} from './artifacts.ts';
import type {ArtifactTransfer} from './artifacts.ts';
import { parseDaemonControlRequest } from './daemon-control.ts';
import type { DaemonCommand } from './daemon-control.ts';
export const DEMO_PROTOCOL = 'fleet-demo.v1';
export const DEMO_MAX_BYTES = 2 * 1024 * 1024;
export type DemoCall = {operation:'artifacts.upload';payload:ArtifactTransfer} | { operation: 'inventory'; payload: Record<string, never> } | { operation: 'artifact'; payload: { taskId: string } } | DaemonCommand;
const allowed = new Set(['artifacts.collect','skills.list','skills.read','skills.stage','workspace.prepare', 'workspace.task', 'task.inspect', 'task.events','task.evidence','task.evidence.ack','task.observation.gaps','task.observation.gaps.ack','task.observation.recheck','task.events.window','task.events.ack', 'task.cancel', 'submit-agent', 'status', 'approval', 'respond', 'daemon.lifecycle']);
export function parseDemoCall(value: unknown): DemoCall {
  const v = value as DemoCall;
  if (!v || typeof v !== 'object' || Object.keys(v).length !== 2 || !Object.hasOwn(v, 'operation') || !Object.hasOwn(v, 'payload')) throw new Error('invalid_demo_call');
  if (v.operation === 'inventory' && v.payload && typeof v.payload === 'object' && !Array.isArray(v.payload) && Object.keys(v.payload).length === 0) return { operation: 'inventory', payload: {} };
  if (v.operation === 'artifacts.upload') return {operation:v.operation,payload:parseArtifactTransfer(v.payload)};
  if (v.operation === 'artifact') {
    const parsed = parseDaemonControlRequest({ protocolVersion: 1, id: 'validate', daemonInstanceId: 'validate', operation: 'task.inspect', payload: v.payload });
    return { operation: 'artifact', payload: { taskId: (parsed.payload as { taskId: string }).taskId } };
  }
  if (!allowed.has(v.operation)) throw new Error('demo_operation_forbidden');
  const { protocolVersion: _p, id: _id, daemonInstanceId: _d, ...command } = parseDaemonControlRequest({ protocolVersion: 1, id: 'validate', daemonInstanceId: 'validate', ...v });
  // Remote Attempt ownership is still single-start; recovery is local IPC only.
  if(command.operation==='submit-agent'&&command.payload.recovery)throw new Error('demo_operation_forbidden');
  return command;
}
