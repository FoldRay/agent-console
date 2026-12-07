import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { consoleScope, parseAgentRegistration } from '@agent-console/contracts';
import type { AgentRegistrationInput, DaemonCommand, DeviceSummary, ExecutionCatalog } from '@agent-console/contracts';
import { ServiceError, ServiceState, workspaceSourceKind } from '@agent-console/local-runtime';
import type { AgentRegistration, ExecutionGrant, WorkspaceGrant } from '@agent-console/local-runtime';
import { ServiceManager } from '@agent-console/local-runtime/service-manager';
import { clientRuntime } from './runtime.ts';
import { cliError } from './errors.ts';

interface SetupPlan {
  version: 1;
  platform: { origin: string; name: string; allowLoopback: boolean };
  service: null | { node: string; entry: string };
  workspaces: { workspaceId: string; repository: string;kind?:'git'|'directory' }[];
  agents: (AgentRegistrationInput & { execution: boolean })[];
}
interface SetupJournal {
  digest: string;
  service: { id: string; baselineRevision: number } | null;
  deviceId: string | null;
}
interface PlatformStatus {
  state: string; origin?: string; name?: string; device?: DeviceSummary | null;
  pairing?: { id: string; code: string; expiresAt: string } | null;
  diagnostic?: string | null;
  execution?: { state: string; diagnostic: string | null; catalogAcknowledged?: boolean; acknowledgedAgents?: ExecutionCatalog['agents'] };
}
interface Dependencies {
  request: (command: DaemonCommand) => Promise<unknown>;
  manager?: Pick<ServiceManager, 'install' | 'intent' | 'wait'>;
}
function invalid(): never { throw new ServiceError('invalid_setup_config', 2); }
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== keys.sort().join()) invalid();
  return value as Record<string, unknown>;
}
function absolute(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return resolve(value);
}
function list(value: unknown): unknown[] { if (!Array.isArray(value) || value.length > 64) invalid(); return value; }
function unique(values: string[]) { if (new Set(values).size !== values.length) invalid(); }
export function parseSetupPlan(value: unknown): SetupPlan {
  const r = object(value, ['version', 'platform', 'service', 'workspaces', 'agents']);
  if (r.version !== 1) invalid();
  const p = object(r.platform, ['origin', 'name', 'allowLoopback']);
  if (typeof p.origin !== 'string' || typeof p.name !== 'string' || typeof p.allowLoopback !== 'boolean' || !p.name.trim() || p.name !== p.name.trim() || p.name.length > 80 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(p.name)) invalid();
  try {
    const url = new URL(p.origin);
    if (url.origin !== p.origin || url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(p.allowLoopback && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) invalid();
  } catch { invalid(); }
  let service: SetupPlan['service'] = null;
  if (r.service === 'bundled') {
    const runtime = clientRuntime();
    if (runtime.distribution === 'workspace_development') throw new ServiceError('setup_stable_service_paths_required', 2);
    service = { node: runtime.node, entry: runtime.daemonEntry };
  } else if (r.service !== null) { const s = object(r.service, ['node', 'entry']); service = { node: absolute(s.node), entry: absolute(s.entry) }; }
  const workspaces = list(r.workspaces).map(item => {
    const hasKind=!!item&&typeof item==='object'&&Object.hasOwn(item,'kind');
    const w = object(item, ['workspaceId', 'repository',...(hasKind?['kind']:[])]);
    if(hasKind&&w.kind!=='git'&&w.kind!=='directory')invalid();
    if (typeof w.workspaceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(w.workspaceId)) invalid();
    return { workspaceId: w.workspaceId, repository: absolute(w.repository),...(hasKind?{kind:w.kind as 'git'|'directory'}:{}) };
  }).sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  unique(workspaces.map(w => w.workspaceId)); unique(workspaces.map(w => w.repository));
  const agents = list(r.agents).map(item => {
    const a = object(item, ['registrationId', 'agentKind', 'nativeCommand', 'workspaceIds', 'execution']);
    if (typeof a.execution !== 'boolean') invalid();
    const { execution, ...input } = a;
    let agent: AgentRegistrationInput;
    try { agent = parseAgentRegistration(input); } catch { invalid(); }
    agent.nativeCommand.file = absolute(agent.nativeCommand.file);
    if (agent.workspaceIds.some(id => !workspaces.some(w => w.workspaceId === id))) invalid();
    return { ...agent, execution };
  }).sort((a, b) => a.registrationId.localeCompare(b.registrationId));
  unique(agents.map(a => a.registrationId));
  return { version: 1, platform: { origin: p.origin, name: p.name, allowLoopback: p.allowLoopback }, service, workspaces, agents };
}
export function readSetupPlan(path: string): SetupPlan {
  try {
    if (!statSync(path).isFile() || statSync(path).size > 262144) invalid();
    return parseSetupPlan(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) { if (error instanceof ServiceError) throw error; return invalid(); }
}
function serviceRecord(directory: string) {
  if (!existsSync(join(directory, 'service.sqlite'))) return null;
  const state = new ServiceState(directory, { readOnly: true });
  try { return state.get(); } finally { state.close(); }
}
function checkWorkspace(workspace: SetupPlan['workspaces'][number]) {
  const details = { workspaceId: workspace.workspaceId };
  let kind;
  try { kind = workspaceSourceKind(workspace.repository); }
  catch { throw new ServiceError('invalid_repository', 2, details); }
  if (kind !== (workspace.kind ?? 'git')) {
    throw new ServiceError(kind === 'directory' ? 'repository_root_required' : 'directory_workspace_contains_git', 2, details);
  }
}
/** Advances only explicitly configured, idempotent onboarding operations. Never launches a task. */
export async function setupNode(directory: string, plan: SetupPlan, options: { timeoutMs: number }, deps: Dependencies) {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 120000) throw new ServiceError('invalid_setup_options', 2);
  directory = resolve(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(directory, 'setup-lock.sqlite'), { timeout: 0 });
  try { lock.exec('BEGIN EXCLUSIVE'); } catch { lock.close(); throw new ServiceError('setup_busy', 5); }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(directory, 'setup.sqlite'));
    db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS setup(id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL)');
    const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    const row = db.prepare('SELECT record FROM setup WHERE id=1').get();
    const journal: SetupJournal = row ? JSON.parse(String(row.record)) : { digest, service: null, deviceId: null };
    if (journal.digest !== digest) throw new ServiceError('setup_config_changed', 2, { nextAction: 'Use individual management commands to change an existing setup.' });
    const save = () => db!.prepare('INSERT INTO setup VALUES(1,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record').run(JSON.stringify(journal));
    if (!row) {
      plan.workspaces.forEach(checkWorkspace);
      save();
    }
    const manager = deps.manager ?? new ServiceManager(directory);
    if (plan.service) {
      let current = serviceRecord(directory);
      if (current && !['installing', 'installed'].includes(current.installation)) throw new ServiceError('setup_service_changed', 5);
      if (journal.service && (!current || current.definition.id !== journal.service.id)) throw new ServiceError('setup_service_changed', 5);
      // install validates fixed paths and resumes an incomplete native registration.
      if (!current || current.installation === 'installing') {
        await manager.install(plan.service.node, plan.service.entry); current = serviceRecord(directory);
      }
      if (!current || current.installation !== 'installed') throw new ServiceError('setup_service_unavailable', 5);
      // Validate even on resume: a completed upgrade preserves service ID but changes its entry.
      const { realpathSync } = await import('node:fs');
      if (current.definition.node !== realpathSync(plan.service.node) || current.definition.entry !== realpathSync(plan.service.entry)) throw new ServiceError('setup_service_changed', 2);
      if (!journal.service) {
        journal.service = { id: current.definition.id, baselineRevision: current.revision }; save();
      }
      if (current.desired === 'stopped') {
        if (current.revision !== journal.service.baselineRevision) throw new ServiceError('setup_service_stopped', 5, { nextAction: 'Start the service explicitly with daemon start --wait, then resume setup.' });
        await manager.intent('running', current.revision);
        current = serviceRecord(directory)!;
      }
      await manager.wait(current, options.timeoutMs);
    }
    const call = async <T>(command: DaemonCommand) => await deps.request(command) as T;
    const lifecycle = await call<{ phase: string; desired: string }>({ operation: 'daemon.lifecycle', payload: {} });
    if (lifecycle.phase !== 'running' || lifecycle.desired !== 'running') throw new ServiceError('setup_daemon_not_running', 5);
    let status = await call<PlatformStatus>({ operation: 'platform.status', payload: {} });
    if (journal.deviceId && status.device?.id !== journal.deviceId) throw new ServiceError('setup_device_changed', 3);
    if (status.state !== 'unpaired' && (status.origin !== plan.platform.origin || status.name !== plan.platform.name)) throw new ServiceError('setup_platform_changed', 3);
    if (status.state === 'unpaired' || status.state === 'starting') status = await call<PlatformStatus>({ operation: 'platform.pair', payload: plan.platform });
    const webUrl = plan.platform.origin + '/nodes?view=devices';
    if (status.state !== 'paired') {
      if (status.diagnostic === 'pairing_owner_mismatch') throw new ServiceError('setup_identity_mismatch',3);
      if (status.pairing && Date.parse(status.pairing.expiresAt) <= Date.now()) throw new ServiceError('platform_pairing_expired',3);
      return {state:'awaiting_web_approval' as const, ready:false, webUrl, pairing:status.pairing, nextAction:'Approve the code on the devices page.'};
    }
    const device = status.device;
    if (!device || Date.parse(device.expiresAt) <= Date.now()) throw new ServiceError('setup_device_unavailable', 3);
    if (device.teamId !== consoleScope.teamId || device.ownerSubject !== consoleScope.ownerSubject) throw new ServiceError('setup_identity_mismatch', 3);
    journal.deviceId = device.id; save();
    for (const workspace of plan.workspaces) {
      try {
        if (row) checkWorkspace(workspace);
        const registered = await call<WorkspaceGrant>({ operation: 'workspace.register', payload: workspace });
        if (!registered.enabled) throw new ServiceError('setup_workspace_disabled', 3);
      } catch (cause) {
        const { error, exitCode } = cliError(cause);
        throw new ServiceError(error.code, exitCode, { workspaceId: workspace.workspaceId, paired: true });
      }
    }
    const expected: { registrationId: string; agentRevision: number; grantRevision: number; workspaceIds: string[] }[] = [];
    for (const { execution, ...input } of plan.agents) {
      const agent = await call<AgentRegistration>({ operation: 'agent.register', payload: input });
      if (!agent.enabled || agent.probe.status !== 'entry_checked') throw new ServiceError('setup_agent_unavailable', 3, { registrationId: input.registrationId, nextAction: 'Inspect the Agent; refresh or change its configuration explicitly.' });
      if (!execution) continue;
      const grants = await call<ExecutionGrant[]>({ operation: 'execution.list', payload: {} });
      let grant = grants.find(g => g.registrationId === agent.registrationId);
      if (!grant) grant = await call<ExecutionGrant>({ operation: 'execution.authorize', payload: { registrationId: agent.registrationId, agentRevision: agent.revision, expectedRevision: 0, workspaceIds: agent.workspaceIds } });
      const target = grant.target;
      if (!grant.enabled || grant.agentRevision !== agent.revision || JSON.stringify(grant.workspaceIds) !== JSON.stringify(agent.workspaceIds) || target.origin !== plan.platform.origin || target.deviceId !== device.id || target.teamId !== device.teamId || target.ownerSubject !== device.ownerSubject) throw new ServiceError('setup_authorization_changed', 3, { registrationId: agent.registrationId, nextAction: 'Inspect execution grants and authorize explicitly if intended; setup never restores revoked grants.' });
      expected.push({ registrationId: agent.registrationId, agentRevision: agent.revision, grantRevision: grant.revision, workspaceIds: agent.workspaceIds });
    }
    const summary = { deviceId: device.id, webUrl, agents: plan.agents.map(a => ({ registrationId: a.registrationId, execution: a.execution })) };
    if (!expected.length) return { ...summary, state: 'registered' as const, ready: false, nextAction: plan.agents.length
      ? 'Agent entries are registered. Remote execution was not enabled by this configuration.'
      : 'Device paired. This configuration did not register any Agents.' };
    const deadline = Date.now() + options.timeoutMs;
    do {
      status = await call<PlatformStatus>({ operation: 'platform.status', payload: {} });
      if (status.device?.id !== device.id) throw new ServiceError('setup_device_changed', 3);
      const link = status.execution;
      if (link?.catalogAcknowledged && link.state === 'online' && expected.every(e => link.acknowledgedAgents?.some(a => a.registrationId === e.registrationId && a.agentRevision === e.agentRevision && a.grantRevision === e.grantRevision && JSON.stringify(a.workspaceIds) === JSON.stringify(e.workspaceIds)))) {
        const current = await call<{ phase: string; desired: string }>({ operation: 'daemon.lifecycle', payload: {} });
        if (current.phase === 'running' && current.desired === 'running') return { ...summary, state: 'ready' as const, ready: true, observedAt: new Date().toISOString(), nextAction: 'The platform acknowledged these Agent grants. Tasks can now be assigned from the web.' };
      }
      if (Date.now() < deadline) await pause(Math.min(250, deadline - Date.now()));
    } while (Date.now() < deadline);
    return { ...summary, state: 'awaiting_publication' as const, ready: false, transport: status.execution?.state ?? 'unsupported', nextAction: 'Check platform status and daemon version, then rerun the same setup command.' };
  } finally { db?.close(); try { lock.exec('ROLLBACK'); } finally { lock.close(); } }
}
