import {DirectoryWorkspaceManager} from './directory-workspace.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, realpathSync, lstatSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, isAbsolute, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkspaceError } from './workspace-store.ts';
import type { WorkspaceStore, WorkspaceGrant, TaskWorkspace } from './workspace-store.ts';
const execute = promisify(execFile);
const identity = (path: string) => { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}`; };
export function localId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new WorkspaceError('invalid_workspace_input');
  return value;
}
export function relativeWorkspaceFile(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1024 || !value || value.includes('\\')) throw new WorkspaceError('invalid_workspace_file');
  for (const part of value.split('/')) {
    if (!part || part === '.' || part === '..' || part.toLowerCase() === '.git' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) throw new WorkspaceError('invalid_workspace_file');
  }
  return value;
}
/** Filesystem + Git orchestration. Caller owns the daemon data-root lock. */
export class GitWorkspaceManager {
  readonly root: string;
  #directories: DirectoryWorkspaceManager; #store: WorkspaceStore; #hooks: string; #queue: Promise<unknown> = Promise.resolve();
  #signal: AbortSignal | undefined;
  constructor(directory: string, store: WorkspaceStore, signal?: AbortSignal) {
    this.#store = store;
    this.#signal = signal;
    this.root = join(realpathSync(directory), 'task-workspaces');
    this.#hooks = join(realpathSync(directory), 'empty-git-hooks');
    this.#directories=new DirectoryWorkspaceManager(this.root,store,signal);
    for (const path of [this.root, this.#hooks]) { mkdirSync(path, { recursive: true, mode: 0o700 }); this.#directory(path); }
  }
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const task = this.#queue.then(() => {
      if (this.#signal?.aborted) throw new WorkspaceError('daemon_stopping');
      return work();
    });
    this.#queue = task.catch(() => {}); return task;
  }
  async #git(cwd: string, args: string[]): Promise<string> {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_')) delete env[key];
    env.GIT_TERMINAL_PROMPT = '0';
    try {
      const result = await execute('git', ['-c', `core.hooksPath=${this.#hooks}`, '-c', 'core.quotePath=false', '-C', cwd, ...args],
        { env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true, killSignal: 'SIGKILL', ...(this.#signal ? { signal: this.#signal } : {}) });
      return result.stdout.replace(/\r?\n$/, '');
    } catch { throw new WorkspaceError('git_operation_failed'); }
  }
  #directory(path: string): void {
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new WorkspaceError('workspace_path_changed');
  }
  async #repository(path: string) {
    const top = realpathSync(await this.#git(path, ['rev-parse', '--show-toplevel']));
    if (top !== path) throw new WorkspaceError('repository_root_required');
    const commonDirectory = realpathSync(await this.#git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    return { commonDirectory, identity: identity(commonDirectory) };
  }
  async #grant(id: string): Promise<WorkspaceGrant> {
    const grant = this.#store.grant(id);
    if (!grant.enabled) throw new WorkspaceError('workspace_disabled');
    if(grant.kind==='directory'){this.#directories.verifySource(grant);return grant;}
    this.#directory(grant.repository);
    const current = await this.#repository(grant.repository);
    if (current.commonDirectory !== grant.commonDirectory || current.identity !== grant.identity) throw new WorkspaceError('repository_identity_changed');
    return grant;
  }
  register(workspaceId: string, repository: string,kind:'git'|'directory'='git'): Promise<WorkspaceGrant> {
    return this.#serial(async () => {
      localId(workspaceId);
      if (typeof repository !== 'string' || !isAbsolute(repository)) throw new WorkspaceError('repository_root_required');
      const canonical = realpathSync(repository); this.#directory(canonical);
      const normalizeDrive = (p: string) => process.platform === 'win32' && /^[A-Za-z]:/.test(p) ? p[0]!.toLowerCase() + p.slice(1) : p;
      const inside = (parent: string, path: string) => { const rel = relative(normalizeDrive(parent), normalizeDrive(path)); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')); };
      if (inside(canonical, this.root) || inside(this.root, canonical)) throw new WorkspaceError('workspace_root_overlap');
      if(kind==='directory')return this.#directories.register(workspaceId,canonical);
      if(kind!=='git')throw new WorkspaceError('invalid_workspace_kind');
      const source = await this.#repository(canonical);
      return this.#store.register({ workspaceId, repository: canonical, ...source, enabled: true });
    });
  }
  #container(task: TaskWorkspace): string {
    this.#directory(this.root);
    const container = dirname(task.directory);
    if (dirname(container) !== this.root || !/^[a-f0-9-]{36}$/.test(container.slice(this.root.length + 1)) || task.directory !== join(container, 'tree')) throw new WorkspaceError('workspace_path_changed');
    return container;
  }
  async #gitBinding(task: TaskWorkspace, grant: WorkspaceGrant, initial: boolean): Promise<string> {
    if(grant.kind==='directory')throw new WorkspaceError('workspace_kind_mismatch');
    const container = this.#container(task); this.#directory(container); this.#directory(task.directory);
    if (lstatSync(join(task.directory, '.git')).isSymbolicLink()) throw new WorkspaceError('workspace_path_changed');
    const source = await this.#repository(task.directory);
    if (source.commonDirectory !== grant.commonDirectory || source.identity !== grant.identity) throw new WorkspaceError('workspace_identity_changed');
    const gitDirectory = realpathSync(await this.#git(task.directory, ['rev-parse', '--absolute-git-dir']));
    if (dirname(gitDirectory) !== join(grant.commonDirectory, 'worktrees')) throw new WorkspaceError('workspace_identity_changed');
    const back = readFileSync(join(gitDirectory, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
    if (realpathSync(back) !== realpathSync(join(task.directory, '.git'))) throw new WorkspaceError('workspace_identity_changed');
    if (initial && await this.#git(task.directory, ['rev-parse', '--verify', 'HEAD']) !== task.baseCommit) throw new WorkspaceError('workspace_base_changed');
    return gitDirectory;
  }
  async #verified(task: TaskWorkspace, grant: WorkspaceGrant): Promise<void> {
    if(grant.kind==='directory'){this.#directories.verify(task,grant);return;}
    if(task.kind==='directory')throw new WorkspaceError('workspace_kind_mismatch');
    const container = this.#container(task); this.#directory(container);
    const markerPath = join(container, 'prepared.json');
    if (lstatSync(markerPath).isSymbolicLink() || statSync(markerPath).size > 16384) throw new WorkspaceError('workspace_completion_unconfirmed');
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    const gitDirectory = await this.#gitBinding(task, grant, task.phase !== 'ready');
    if (marker.protocolVersion !== 1 || marker.taskId !== task.taskId || marker.workspaceId !== task.workspaceId || marker.baseCommit !== task.baseCommit || marker.directory !== task.directory || marker.gitDirectory !== gitDirectory || marker.commonDirectory !== grant.commonDirectory || marker.directoryIdentity !== identity(task.directory) || marker.gitIdentity !== identity(gitDirectory) || (task.gitDirectory !== null && task.gitDirectory !== gitDirectory)) throw new WorkspaceError('workspace_completion_unconfirmed');
  }
  prepare(workspaceId: string, taskId: string, sourceRef: string): Promise<TaskWorkspace> {
    return this.#serial(async () => {
      localId(workspaceId); localId(taskId);
      if (typeof sourceRef !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9/._-]{0,255}$/.test(sourceRef)) throw new WorkspaceError('invalid_source_ref');
      const prior = this.#store.task(taskId);
      if (prior && (prior.workspaceId !== workspaceId || prior.sourceRef !== sourceRef)) throw new WorkspaceError('task_workspace_conflict');
      const grant = await this.#grant(workspaceId);
      if(grant.kind==='directory')return this.#directories.prepare(grant,taskId,sourceRef,prior);
      let task = prior;
      if (!task) {
        const baseCommit = await this.#git(grant.repository, ['rev-parse', '--verify', '--end-of-options', `${sourceRef}^{commit}`]);
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) throw new WorkspaceError('invalid_base_commit');
        task = this.#store.plan({ taskId, workspaceId, sourceRef, baseCommit, directory: join(this.root, randomUUID(), 'tree'), phase: 'planned', diagnostic: null, gitDirectory: null });
      }
      if (task.phase === 'needs_attention') return task;
      if(task.kind==='directory'||task.baseCommit===null)throw new WorkspaceError('workspace_kind_mismatch');
      try {
        if (task.phase === 'planned') {
          task = this.#store.transition(taskId, 'creating');
          const container = this.#container(task); mkdirSync(container, { mode: 0o700 });
          await this.#git(grant.repository, ['worktree', 'add', '--detach', task.directory, task.baseCommit!]);
          const gitDirectory = await this.#gitBinding(task, grant, true);
          writeFileSync(join(container, 'prepared.json'), JSON.stringify({ protocolVersion: 1, taskId, workspaceId, baseCommit: task.baseCommit,
            directory: task.directory, gitDirectory, commonDirectory: grant.commonDirectory,
            directoryIdentity: identity(task.directory), gitIdentity: identity(gitDirectory) }), { flag: 'wx', mode: 0o600, flush: true });
        }
        await this.#verified(task, grant);
        if (!this.#store.grant(workspaceId).enabled) throw new WorkspaceError('workspace_disabled');
        if (task.phase === 'ready') return task;
        const gitDirectory = realpathSync(await this.#git(task.directory, ['rev-parse', '--absolute-git-dir']));
        return this.#store.transition(taskId, 'ready', null, gitDirectory);
      } catch (error) {
        if (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE')) throw error;
        return this.#store.transition(taskId, 'needs_attention', error instanceof WorkspaceError ? error.message : 'workspace_completion_unconfirmed');
      }
    });
  }
  verify(taskId: string): Promise<TaskWorkspace> {
    return this.#serial(async () => {
      const task = this.#store.requireEnabledTask(localId(taskId));
      try { const grant = await this.#grant(task.workspaceId); await this.#verified(task, grant); }
      catch (error) {
        this.#store.transition(taskId, 'needs_attention', error instanceof WorkspaceError ? error.message : 'workspace_completion_unconfirmed');
        throw new WorkspaceError('task_workspace_not_ready');
      }
      return this.#store.requireEnabledTask(taskId);
    });
  }
  /** Existing bound attempts may archive after execution grants are disabled. Never grants new writes. */
  verifyForArchive(taskId: string): Promise<TaskWorkspace> {
    return this.#serial(async () => {
      const task = this.#store.task(localId(taskId));
      if (!task || task.phase !== 'ready') throw new WorkspaceError('task_workspace_not_ready');
      await this.#verified(task, this.#store.grant(task.workspaceId));
      return task;
    });
  }
}
