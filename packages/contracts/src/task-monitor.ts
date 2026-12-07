/** Metadata only. Native prompts, paths, commands and output never belong here. */
export interface ManagedTaskSummary {
  id: string;
  runId: string;
  name: string;
  runName: string;
  agentId: string;
  workspaceId: string | null;
  source: 'fleet';
  state: string;
  runState: string;
  waitReason: 'dependencies' | 'capacity' | 'resource' | null;
  createdAt: string;
  observedAt: string | null;
  observation: 'recorded' | 'current' | 'stale' | 'offline' | 'pending';
}

export interface ManagedTaskPage {
  items: ManagedTaskSummary[];
  total: number;
  page: number;
  pageSize: number;
  agents: string[];
  online: boolean;
  serverTime: string;
}
