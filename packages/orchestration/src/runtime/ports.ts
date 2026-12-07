import type { DemoCall, ExecutionCatalog, ExecutionRequest, ToolProfile, DeviceSummary } from '@agent-console/contracts';

/** Runtime-neutral transport. The HTTP/WebSocket owner supplies this port. */
export interface EngineRpc {
  online(): boolean;
  call(call: DemoCall): Promise<any>;
}
export interface ExecutionResource {
  toolProfile?: ToolProfile;
  id: string; deviceId: string; teamId: string; registrationId: string; workspaceId: string;
  agentRevision: number; grantRevision: number; kind: 'codex' | 'claude'; version: string | null; published: boolean;
}
export type ExecutionTaskTarget = Omit<ExecutionResource, 'published' | 'version' | 'kind'>;
export interface ExecutionDirectoryPort {
  get(teamId: string, id: string): ExecutionResource | null;
  list(teamId: string): (ExecutionResource & {deviceName: string; platform: DeviceSummary['platform']})[];
}
export interface ExecutionGatewayPort {
  online(teamId: string, deviceId: string): boolean;
  status(teamId: string, deviceId: string): {online: boolean; lifecycle: ExecutionCatalog['lifecycle'] | null; capabilities?: ExecutionCatalog['capabilities']};
  call(teamId: string, deviceId: string, input: ExecutionRequest): Promise<any>;
}
