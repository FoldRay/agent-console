import type { ManagedTaskPage, ManagedTaskSummary } from '@agent-console/contracts';
import { runName, terminal } from './demo-store.ts';
import type { DemoRun, DemoTask } from './demo-store.ts';

const priority: Record<string, number> = { awaiting_approval: 0, unknown: 1, cancelling: 2, running: 3, dispatching: 4, archiving: 5, queued: 6 };
function observation(task: DemoTask, online: boolean, now: number): ManagedTaskSummary['observation'] {
  if (terminal.has(task.state)) return 'recorded';
  if (!task.command) return 'pending';
  if (!online) return 'offline';
  const at = Date.parse(task.observedAt ?? '');
  return Number.isFinite(at) && at <= now && now - at <= 20000 ? 'current' : 'stale';
}

/** Caller must authorize both device.read and run.read before collecting metadata. */
export function managedTaskPage(runs: Iterable<DemoRun>, online: boolean | ((task: DemoTask) => boolean), query: URLSearchParams, now = Date.now(), anyOnline?: boolean): ManagedTaskPage {
  const view = query.get('view') ?? 'active', agent = query.get('agent');
  const page = Number(query.get('page') ?? 1), pageSize = Number(query.get('pageSize') ?? 20);
  if (!['active', 'attention', 'finished', 'all'].includes(view) || !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 || (agent?.length ?? 0) > 128) throw new Error('invalid_monitor_query');
  const agents = new Set<string>(), rows: ManagedTaskSummary[] = [];
  for (const run of runs) for (const task of run.tasks) {
    if(task.node.api)continue;
    const agentId=task.node.agentId!;
    agents.add(agentId);
    if (agent && task.node.agentId !== agent) continue;
    if (view === 'active' && terminal.has(task.state) || view === 'finished' && !terminal.has(task.state) || view === 'attention' && !['awaiting_approval', 'unknown', 'failed'].includes(task.state)) continue;
    rows.push({ id: task.id, runId: run.id, name: task.node.name, runName: runName(run), agentId, workspaceId: typeof task.workspace?.workspaceId === 'string' ? task.workspace.workspaceId : null, source: 'fleet', state: task.state, runState: run.state, waitReason: task.waitReason ?? null, createdAt: run.createdAt, observedAt: task.observedAt ?? null, observation: observation(task, typeof online === 'function' ? online(task) : online, now) });
  }
  rows.sort((a, b) => (priority[a.state] ?? 7) - (priority[b.state] ?? 7) || b.createdAt.localeCompare(a.createdAt) || a.runId.localeCompare(b.runId) || a.id.localeCompare(b.id));
  return { items: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize, agents: [...agents].sort(), online: typeof online === 'boolean' ? online : anyOnline ?? rows.some(row=>row.observation==='current'||row.observation==='stale'), serverTime: new Date(now).toISOString() };
}
