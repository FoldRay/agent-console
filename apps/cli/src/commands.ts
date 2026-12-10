import {codexHookConfig} from './codex-hook.ts';
import {parseToolProfile} from '@agent-console/contracts';
import { Args, Command, Flags } from '@oclif/core';
import { isAbsolute, resolve } from 'node:path';
import { HostControlError, parseDaemonControlRequest } from '@agent-console/contracts';
import type { DaemonCommand } from '@agent-console/contracts';
import type { AgentStore, executionGrantView } from '@agent-console/local-runtime';
import { connectDaemonControl, readDaemonDescriptor } from '@agent-console/local-runtime/daemon-channel';
import { ServiceError } from '@agent-console/local-runtime/service-error';
import type { AgentEnvironmentReport, RegisteredEnvironmentReport } from './agent-query-output.ts';
import { CliFailure } from './errors.ts';
import {clientRuntime, defaultNodeDirectory} from './runtime.ts';
import {authorizeTerminal, revokeTerminal, type TerminalStatus} from './terminal.ts';

const common = {
  'data-dir': Flags.string({ default: async () => defaultNodeDirectory(), description: 'Agent Console node data directory' }),
  json: Flags.boolean({ description: 'One schemaVersion=1 JSON response' }),
  'no-interactive': Flags.boolean({ description: 'Never prompt; setup requires --config in this mode' }),
};
const idArg = { id: Args.string({ required: true, description: 'Full resource ID; no fuzzy matching' }) };
const nodeFlags = {...common, 'data-dir': Flags.string({ default: async () => defaultNodeDirectory() })};
const limitFlag = Flags.integer({ default: 32, min: 1, max: 64 });
export const localWarnings = ['local_only: platform connection and business completion are not determined'];
function agentView(value: unknown) {
  // Native argument prefixes can contain sensitive configuration. Never print them.
  const a = value as Record<string, unknown>;
  const p = a.probe as Record<string, unknown>;
  return { registrationId: a.registrationId, agentKind: a.agentKind === 'claude' ? 'claude-code' : a.agentKind,
    workspaceIds: a.workspaceIds, enabled: a.enabled, revision: a.revision,
    ...(a.removal?{removal:a.removal}:{}),...(a.platformRemoval?{platformRemoval:a.platformRemoval}:{}),
    probe: { status: p.status, compatibility: p.compatibility, version: p.version, adapterVersion: p.adapterVersion,
      diagnostic: p.diagnostic, checkedAt: p.checkedAt },...(a.sandboxCheck?{sandboxCheck:a.sandboxCheck}:{}),...(a.runtimeRead?{runtimeRead:a.runtimeRead}:{}) };
}
abstract class LocalCommand extends Command {
  static flags = common;
  // The entry point owns all rendering, including parse errors and interrupts.
  protected override async catch(error: Error): Promise<never> { throw error; }
  async request(directory: string, command: DaemonCommand): Promise<unknown> {
    parseDaemonControlRequest({ protocolVersion: 1, id: 'validate', daemonInstanceId: 'validate', ...command });
    let descriptor;
    try { descriptor = readDaemonDescriptor(resolve(directory)); }
    catch (error) {
      if (error instanceof HostControlError) throw error;
      if (error instanceof SyntaxError) throw new CliFailure('invalid_daemon_descriptor', 2);
      throw new CliFailure('daemon_unavailable', 5);
    }
    if (command.operation === 'workspace.list' && !descriptor.workspaceList) throw new CliFailure('unsupported_operation', 4);
    if (command.operation.startsWith('terminal.') && !descriptor.personalTerminal) throw new CliFailure('personal_terminal_unsupported', 4);
    const client = await connectDaemonControl(descriptor,command.operation==='agent.verify-sandbox'?180000:15000);
    try { return await client.request(command); }
    finally { client.close(); }
  }
  protected listRegistrations(directory: string, after: string | null, limit: number) {
    return this.request(directory, { operation: 'agent.list', payload: { afterRegistrationId: after, limit } }) as Promise<ReturnType<AgentStore['list']>>;
  }
  protected async terminalStatus(directory: string, human: boolean, page?: Set<string>) {
    const status = await this.request(directory, {operation:'terminal.list',payload:{}}) as TerminalStatus;
    if (human && status.personalEntryPolicy === 'registered_command') {
      // Paths are only shown on this device, when the registered launcher needs attention.
      const missing = status.transport.sent.filter(s => s.unavailable && (!page || page.has(s.registrationId)) &&
        status.grants.some(g => g.enabled && g.registrationId === s.registrationId && g.workspaceIds.includes(s.workspaceId)));
      for (const id of new Set(missing.map(s => s.registrationId))) {
        const agent = await this.request(directory,{operation:'agent.get',payload:{registrationId:id}}) as {nativeCommand:{file:string}};
        for (const target of missing) if (target.registrationId === id) target.entryPath = agent.nativeCommand.file;
      }
    }
    return status;
  }
}
class RuntimeInfo extends Command {
  static summary = '查看已安装的 Node 和后台服务入口路径';
  static description='Show installed Node and daemon entry paths without starting or installing anything';
  static flags={json:common.json,'no-interactive':common['no-interactive']};
  protected override async catch(error:Error):Promise<never>{throw error;}
  async run(){await this.parse(RuntimeInfo);return clientRuntime();}
}
class Setup extends LocalCommand {
  static summary = '连接这台设备，并选择工作区和 Agent';
  static description = 'Connect this node with a TTY wizard or an explicit JSON plan; resume after web approval';
  static flags = { ...common, config: Flags.string({ description: 'Explicit JSON plan; required without an interactive terminal' }),
    timeout: Flags.integer({ default: 30, min: 1, max: 120, description: 'Bounded service/publication wait in seconds' }) };
  async run() {
    const { flags } = await this.parse(Setup);
    const { readSetupPlan, setupNode } = await import('./setup.ts');
    const options = {timeoutMs:flags.timeout * 1000};
    const execute = (plan: ReturnType<typeof readSetupPlan>, opts = options) => setupNode(flags['data-dir'], plan, opts, { request: command => this.request(flags['data-dir'], command) });
    if (flags.config) return execute(readSetupPlan(flags.config));
    if (flags.json || flags['no-interactive'] || !process.stdin.isTTY || !process.stderr.isTTY) throw new CliFailure('setup_config_required', 2);
    const { runSetupWizard, terminalWizardUI } = await import('./setup-wizard.ts');
    return runSetupWizard(flags['data-dir'], options, { ui: await terminalWizardUI(), run: execute });
  }
}
class WorkspaceRegister extends LocalCommand {
  static summary = '登记 Git 仓库或普通目录为工作区';
  static description = 'Authorize an existing Git repository or explicit directory workspace';
  static args = idArg;
  static flags = { ...common, path: Flags.string({ required: true }),kind:Flags.string({options:['git','directory'],description:'Workspace source type; defaults to git'}) };
  async run() {
    const { args, flags } = await this.parse(WorkspaceRegister);
    return this.request(flags['data-dir'], { operation: 'workspace.register', payload: { workspaceId: args.id, repository: resolve(flags.path),...(flags.kind?{kind:flags.kind as 'git'|'directory'}:{}) } });
  }
}
class WorkspaceInspect extends LocalCommand {
  static summary = '查看工作区的登记信息';
  static description = 'Inspect a registered workspace'; static args = idArg;
  async run() { const { args, flags } = await this.parse(WorkspaceInspect); return this.request(flags['data-dir'], { operation: 'workspace.get', payload: { workspaceId: args.id } }); }
}
class WorkspaceList extends LocalCommand {
  static summary = '列出可供 Agent 使用的工作区 ID 和路径';
  static description = 'List enabled workspace IDs and their paths on this node';
  async run() {
    const { flags } = await this.parse(WorkspaceList);
    return { items: await this.request(flags['data-dir'], { operation: 'workspace.list', payload: {} }) };
  }
}
class WorkspaceDisable extends LocalCommand {
  static summary = '停用工作区，已有任务继续运行';
  static description = 'Block new starts in a workspace; existing executions continue'; static args = idArg;
  async run() { const { args, flags } = await this.parse(WorkspaceDisable); return this.request(flags['data-dir'], { operation: 'workspace.disable', payload: { workspaceId: args.id } }); }
}
class AgentRegister extends LocalCommand {
  static summary = '登记本机 Agent，自动查找入口和工作区';
  static description = 'Register a local Agent using PATH and the sole enabled workspace, or explicit options';
  static args = { kind: Args.string({ options: ['codex', 'claude-code', 'claude'] }) };
  static flags = { ...nodeFlags,
    id: Flags.string(), executable: Flags.string(),
    workspace: Flags.string({ multiple: true, multipleNonGreedy: true }),
    arg: Flags.string({ multiple: true, multipleNonGreedy: true, description: 'Native prefix argument; repeat, use --arg=value for flags' }) };
  async run() {
    const { args, flags } = await this.parse(AgentRegister);
    const { resolveRegistration } = await import('./agent-register.ts');
    const interactive = process.stdin.isTTY && process.stderr.isTTY && !flags.json && !flags['no-interactive'];
    const ui = interactive ? await (await import('./setup-wizard.ts')).terminalWizardUI() : undefined;
    const request = (command: DaemonCommand) => this.request(flags['data-dir'], command);
    const payload = await resolveRegistration(args.kind, flags, request, ui);
    return agentView(await request({ operation: 'agent.register', payload }));
  }
}
class AgentInspect extends LocalCommand {
  static summary = '查看 Agent 的登记信息和本机入口检查结果';
  static description = 'Inspect local registration and entry check (not platform readiness)'; static args = idArg;
  async run() { const { args, flags } = await this.parse(AgentInspect); return agentView(await this.request(flags['data-dir'], { operation: 'agent.get', payload: { registrationId: args.id } })); }
}
class AgentDoctor extends LocalCommand {
  static summary = '检查本机 Agent 的沙箱依赖，可指定登记 ID';
  static description = 'Check sandbox prerequisites for one or all local registrations in the daemon environment';
  static args = { id: Args.string({ description: 'Exact registration ID; omit to check all current registrations' }) };
  static flags = nodeFlags;

  private async inspectAll(directory: string, inspect: (id: string) => Promise<AgentEnvironmentReport>) {
    const items: RegisteredEnvironmentReport[] = [];
    let after: string | null = null;
    do {
      const page = await this.listRegistrations(directory, after, 64);
      for (const agent of page.items) {
        if (agent.removal) continue;
        items.push({ registrationId: agent.registrationId, ...await inspect(agent.registrationId) });
      }
      after = page.nextAfterRegistrationId;
    } while (after !== null);
    return { items };
  }

  async run() {
    const { args, flags } = await this.parse(AgentDoctor);
    const directory = flags['data-dir'];
    const inspect = (registrationId: string) => this.request(directory, {
      operation: 'agent.environment', payload: { registrationId },
    }) as Promise<AgentEnvironmentReport>;
    const report = args.id === undefined ? await this.inspectAll(directory, inspect) : await inspect(args.id);
    const reports = 'items' in report ? report.items : [report];
    if (reports.some(item => item.status === 'action_required')) {
      throw new ServiceError('agent_environment_action_required', 6, report);
    }
    return report;
  }
}
class AgentDisable extends LocalCommand {
  static summary = '禁止 Agent 接收新任务，已有任务继续运行';
  static description = 'Disable new starts without cancelling an existing execution'; static args = idArg;
  async run() { const { args, flags } = await this.parse(AgentDisable); return agentView(await this.request(flags['data-dir'], { operation: 'agent.disable', payload: { registrationId: args.id } })); }
}
class AgentEnable extends LocalCommand {
  static summary = '重新检查并启用 Agent，执行和观察权限需重新授权';
  static description = 'Recheck and enable a disabled registration; execution and observation need fresh authorization'; static args = idArg;
  static flags = { ...common, revision: Flags.integer({ required: true, min: 1 }) };
  async run() {
    const { args, flags } = await this.parse(AgentEnable);
    const result=await this.request(flags['data-dir'], { operation: 'agent.enable', payload: { registrationId: args.id, expectedRevision: flags.revision } }) as {enabled:boolean};
    const registration=agentView(result);
    if(!result.enabled){const {ServiceError}=await import('@agent-console/local-runtime/service-error');throw new ServiceError('agent_enable_failed',6,{registration});}
    return registration;
  }
}
class AgentUnregister extends LocalCommand {
  static summary = '注销 Agent，保留任务和历史记录';
  static description = 'Permanently withdraw a registration after active executions stop; retain tasks and history'; static args = idArg;
  async run() { const { args, flags } = await this.parse(AgentUnregister); return agentView(await this.request(flags['data-dir'], { operation: 'agent.unregister', payload: { registrationId: args.id } })); }
}
class AgentRecover extends LocalCommand {
  static summary = '查看 Agent 升级后的恢复计划，按需恢复已有授权';
  static description = 'Inspect update recovery, or explicitly verify and restore existing authorization scopes';
  static args = idArg;
  static flags = {...nodeFlags, apply: Flags.boolean(), execution: Flags.boolean(), observation: Flags.boolean(),
    terminal: Flags.boolean({exclusive:['execution','observation','refresh-runtime','allow-model']}),
    'refresh-runtime': Flags.boolean(),
    'allow-model': Flags.boolean(), model: Flags.string({dependsOn:['allow-model']})};
  async run() {
    const {args,flags} = await this.parse(AgentRecover);
    const {recoverAgent} = await import('./agent-recovery.ts');
    return recoverAgent(flags['data-dir'],args.id,{
      apply:flags.apply,terminal:flags.terminal,execution:flags.execution,observation:flags.observation,
      refreshRuntime:flags['refresh-runtime'],
      allowModel:flags['allow-model'],...(flags.model && {model:flags.model}),
    },{request:command=>this.request(flags['data-dir'],command)});
  }
}
class AgentRefresh extends LocalCommand {
  static summary = '重新检测已登记的 Agent 入口';
  static description = 'Refresh entry check using an explicit expected revision'; static args = idArg;
  static flags = { ...common, revision: Flags.integer({ required: true, min: 1 }) };
  async run() { const { args, flags } = await this.parse(AgentRefresh); return agentView(await this.request(flags['data-dir'], { operation: 'agent.refresh', payload: { registrationId: args.id, expectedRevision: flags.revision } })); }
}
class AgentList extends LocalCommand {
  static summary = '查看本机 Agent 和各工作区的网页终端状态';
  static description = 'List local registrations in bounded pages. Use terminal list --json for personal terminals and execution list --json for task grants.';
  static flags = { ...nodeFlags, after: Flags.string(), limit: limitFlag };
  async run() {
    const { flags } = await this.parse(AgentList);
    const page = await this.listRegistrations(flags['data-dir'], flags.after ?? null, flags.limit);
    const result = { ...page, items: page.items.map(agentView) };
    if (flags.json || !page.items.length) return result;
    let terminal: TerminalStatus | null = null;
    try {
      terminal = await this.terminalStatus(flags['data-dir'],true,new Set(page.items.map(a=>a.registrationId)));
    } catch (error) {
      if (!(error instanceof CliFailure && error.message === 'personal_terminal_unsupported')) throw error;
    }
    const personalIds = new Set(terminal?.grants.filter(g => g.enabled).map(g => g.registrationId));
    let execution: ReturnType<typeof executionGrantView>[] = [];
    if (terminal && page.items.some(a => a.enabled && !a.removal && !personalIds.has(a.registrationId))) {
      execution = await this.request(flags['data-dir'], {operation:'execution.list',payload:{}}) as typeof execution;
    }
    return { ...result, terminal, executionTerminals: execution.filter(g => g.enabled && g.interactiveTerminal), directory: flags['data-dir'] };
  }
}
class AgentVerifySandbox extends LocalCommand {
  static summary = '在临时工作区验证沙箱。Claude 检测需要显式允许使用模型';
  static description='Verify sandbox in a temporary project. Claude requires --allow-model (up to 2 turns/120 seconds); no execution authorization';
  static args=idArg;
  static flags={...common,revision:Flags.integer({required:true,min:1}),model:Flags.string({dependsOn:['allow-model'],description:'Claude diagnostic model for this invocation only; does not change registration'}),'allow-model':Flags.boolean({description:'Allow bounded model usage for the Claude sandbox diagnostic',default:false})};
  async run(){
    const {args,flags}=await this.parse(AgentVerifySandbox);
    if(flags['allow-model']){
      const environment=await this.request(flags['data-dir'],{operation:'agent.environment',payload:{registrationId:args.id}}) as {status:string};
      if(environment.status==='action_required'){
        const {ServiceError}=await import('@agent-console/local-runtime/service-error');
        throw new ServiceError('agent_environment_action_required',6,environment);
      }
    }
    const result=await this.request(flags['data-dir'],{operation:'agent.verify-sandbox',payload:{registrationId:args.id,expectedRevision:flags.revision,...(flags['allow-model']?{allowModel:true}:{}),...(flags.model?{model:flags.model}:{})}}) as {sandboxCheck:{status:string}};
    const view={...agentView(result),...(flags.model?{diagnosticModel:flags.model}:{})};
    if(result.sandboxCheck.status!=='passed'){
      const {ServiceError}=await import('@agent-console/local-runtime/service-error');
      throw new ServiceError('agent_sandbox_check_failed',result.sandboxCheck.status==='unsupported'?4:6,{registration:view});
    }
    return view;
  }
}
class AgentRuntimeConfigure extends LocalCommand {
  static summary = '替换 Agent 可读取的运行时路径。修改会使原执行授权失效';
  static description='Configure explicit local runtime read paths; replaces the whole list and invalidates old execution authorization';
  static args=idArg;
  static flags={...common,revision:Flags.integer({required:true,min:1}),read:Flags.string({multiple:true,multipleNonGreedy:true,exclusive:['clear']}),clear:Flags.boolean({exclusive:['read']})};
  async run(){
    const {args,flags}=await this.parse(AgentRuntimeConfigure);
    if(!flags.clear&&!flags.read?.length||flags.read?.some(path=>!isAbsolute(path)))throw new CliFailure('invalid_arguments',2);
    return this.request(flags['data-dir'],{operation:'agent.runtime.configure',payload:{registrationId:args.id,expectedRevision:flags.revision,readPaths:flags.read??[]}});
  }
}
class AgentRuntimeInspect extends LocalCommand {
  static summary = '查看已授权的运行时读取路径';
  static description='Inspect locally authorized runtime read paths and current filesystem identity';static args=idArg;
  async run(){const{args,flags}=await this.parse(AgentRuntimeInspect);return this.request(flags['data-dir'],{operation:'agent.runtime.inspect',payload:{registrationId:args.id}});}
}
class TaskInspect extends LocalCommand {
  static summary = '查看本机任务的工作区和执行状态';
  static description = 'Inspect the local Task workspace, bound start and collected host state'; static args = idArg;
  async run() { const { args, flags } = await this.parse(TaskInspect); return this.request(flags['data-dir'], { operation: 'task.inspect', payload: { taskId: args.id } }); }
}
class TaskList extends LocalCommand {
  static summary = '列出本机已观察到的任务';
  static description = 'List local Task metadata and observed states; not platform business completion';
  static flags = { ...common, workspace: Flags.string(), agent: Flags.string(), after: Flags.string(), limit: limitFlag };
  async run() {
    const { flags } = await this.parse(TaskList);
    return this.request(flags['data-dir'], { operation: 'task.list', payload: { workspaceId: flags.workspace ?? null, registrationId: flags.agent ?? null, afterTaskId: flags.after ?? null, limit: flags.limit } });
  }
}
class TaskAttempts extends LocalCommand {
  static summary = '查看同一任务的历次执行记录';
  static description = 'Read one page of immutable Attempt history for a local Task'; static args=idArg;
  static flags={...common,after:Flags.string(),limit:limitFlag};
  async run(){const {args,flags}=await this.parse(TaskAttempts);return this.request(flags['data-dir'],{operation:'task.attempts',payload:{taskId:args.id,afterAttemptId:flags.after??null,limit:flags.limit}});}
}
class TaskCancel extends LocalCommand {
  static summary = '请求取消任务，随后可用 tasks inspect 查看是否已停止';
  static description = 'Persist cancellation of one local Task; accepted does not mean execution stopped'; static args = idArg;
  static flags = { ...common, 'request-id': Flags.string({ required: true, description: 'Stable cancellation ID; reuse after an uncertain reply' }) };
  async run() {
    const { args, flags } = await this.parse(TaskCancel);
    const result = await this.request(flags['data-dir'], { operation: 'task.cancel', payload: { taskId: args.id, cancellationId: flags['request-id'] } }) as Record<string, unknown>;
    return { ...result, query: 'tasks inspect ' + args.id };
  }
}
class TaskLogs extends LocalCommand {
  static summary = '读取指定任务的一页本机事件';
  static description = 'Read one finite page of locally collected Task events'; static args = idArg;
  static flags = { ...common, attempt: Flags.string(), after: Flags.integer({ default: 0, min: 0 }), limit: limitFlag };
  async run() {
    const { args, flags } = await this.parse(TaskLogs);
    return this.request(flags['data-dir'], { operation: 'task.events', payload: { taskId: args.id, attemptId: flags.attempt ?? null, afterSeq: flags.after, limit: flags.limit } });
  }
}
class StartInspect extends LocalCommand {
  static summary = '查看指定启动请求的处理回执';
  static description = 'Inspect a local start receipt by command ID (development diagnostic)'; static args = idArg;
  async run() {
    const { args, flags } = await this.parse(StartInspect);
    const receipt = await this.request(flags['data-dir'], { operation: 'status', payload: { commandId: args.id } });
    if (receipt === null) throw new CliFailure('start_not_found', 2);
    return receipt;
  }
}
class DaemonInstall extends LocalCommand {
  static summary = '将后台服务安装到当前用户账号';
  static description = 'Install the current-user service with explicit stable Node and daemon paths';
  static flags = { ...common, node: Flags.string({ required: true }), entry: Flags.string({ required: true }) };
  async run() {
    const { flags } = await this.parse(DaemonInstall);
    const { ServiceManager } = await import('@agent-console/local-runtime/service-manager');
    return new ServiceManager(flags['data-dir']).install(flags.node, flags.entry);
  }
}
class DaemonStatus extends LocalCommand {
  static summary = '查看后台服务的运行状态和本机连接';
  static description = 'Inspect desired intent, historical observation, native service and live IPC separately';
  async run() { const { flags } = await this.parse(DaemonStatus); const { ServiceManager } = await import('@agent-console/local-runtime/service-manager'); return new ServiceManager(flags['data-dir']).status(); }
}
const serviceFlags = { ...common, wait: Flags.boolean(), timeout: Flags.integer({ default: 30, min: 1, max: 120, description: 'CLI wait seconds; does not change the drain deadline' }) };
class DaemonStart extends LocalCommand {
  static summary = '启动本机后台服务';
  static description = 'Persist running intent and ask the user service manager to start the daemon';
  static flags = serviceFlags;
  async run() {
    const { flags } = await this.parse(DaemonStart); const { ServiceManager } = await import('@agent-console/local-runtime/service-manager');
    const manager = new ServiceManager(flags['data-dir']); const request = await manager.intent('running');
    return flags.wait ? manager.wait(request, flags.timeout * 1000) : request;
  }
}
class DaemonStop extends LocalCommand {
  static summary = '等待现有任务结束后停止后台服务';
  static description = 'Persist stop intent and drain existing executions; unknown execution blocks completion';
  static flags = serviceFlags;
  async run() {
    const { flags } = await this.parse(DaemonStop); const { ServiceManager } = await import('@agent-console/local-runtime/service-manager');
    const manager = new ServiceManager(flags['data-dir']); const request = await manager.intent('stopped');
    return flags.wait ? manager.wait(request, flags.timeout * 1000) : request;
  }
}
class DaemonUninstall extends LocalCommand {
  static summary = '等待任务结束并卸载后台服务，保留节点数据';
  static description = 'Drain executions and remove owned user service registrations; preserve all data';
  static flags = { ...common, timeout: serviceFlags.timeout };
  async run() { const { flags } = await this.parse(DaemonUninstall); const { ServiceManager } = await import('@agent-console/local-runtime/service-manager'); return new ServiceManager(flags['data-dir']).uninstall(flags.timeout * 1000); }
}
class DaemonUpgrade extends LocalCommand {
  static summary = '切换到兼容的新版后台服务，升级后保持停止';
  static description = 'Drain and switch to a compatible side-by-side daemon version; leave the service stopped';
  static flags = { ...common, node: Flags.string({ required: true }), entry: Flags.string({ required: true }), timeout: serviceFlags.timeout, 'migrate-data': Flags.boolean({ description: 'Back up and migrate fleet-local-v1/v2 data to fleet-local-v3; no automatic rollback', default: false }) };
  async run() {
    const { flags } = await this.parse(DaemonUpgrade);
    const { ServiceManager } = await import('@agent-console/local-runtime/service-manager');
    return new ServiceManager(flags['data-dir']).upgrade(flags.node, flags.entry, flags.timeout * 1000, flags['migrate-data']);
  }
}
class OperationInspect extends LocalCommand {
  static summary = '查看服务管理请求的处理进度和结果';
  static description = 'Inspect a durable local service management request'; static args = idArg;
  async run() { const { args, flags } = await this.parse(OperationInspect); const { ServiceManager } = await import('@agent-console/local-runtime/service-manager'); return new ServiceManager(flags['data-dir']).operation(args.id); }
}
class Doctor extends LocalCommand {
  static summary = '检查本机环境、后台服务和 Agent 状态';
  static description = 'Read-only local environment, service, IPC and historical Agent diagnostics';
  async run() {
    const { flags } = await this.parse(Doctor);
    const { diagnoseLocal } = await import('@agent-console/local-runtime/doctor');
    const report = await diagnoseLocal(flags['data-dir']);
    if (!report.healthy) { const { ServiceError } = await import('@agent-console/local-runtime/service-error'); throw new ServiceError('doctor_checks_failed', 6, report); }
    return report;
  }
}
class SkillRegister extends LocalCommand {
  static summary = '登记可从工作区同步的技能目录';
  static description = 'Register a local skill folder for explicit synchronization from this workspace'; static args = idArg;
  static flags = {...common,workspace:Flags.string({required:true}),directory:Flags.string({required:true})};
  async run() { const {args,flags}=await this.parse(SkillRegister); return this.request(flags['data-dir'],{operation:'skills.register',payload:{sourceId:args.id,workspaceId:flags.workspace,directory:flags.directory}}); }
}
class SkillDisable extends LocalCommand {
  static summary = '停止远程读取已登记的技能';
  static description = 'Revoke remote reads of a registered local skill'; static args = idArg;
  async run() { const {args,flags}=await this.parse(SkillDisable); return this.request(flags['data-dir'],{operation:'skills.disable',payload:{sourceId:args.id}}); }
}
class SkillList extends LocalCommand {
  static summary = '列出工作区已登记的技能';
  static description = 'List explicitly registered skills for a workspace';
  static flags = {...common,workspace:Flags.string({required:true})};
  async run() { const {flags}=await this.parse(SkillList); return this.request(flags['data-dir'],{operation:'skills.list',payload:{workspaceId:flags.workspace}}); }
}
class TerminalAuthorize extends LocalCommand {
  static summary = '开通设备的个人网页终端';
  static description = 'Authorize owner-only interactive access in selected workspaces without publishing execution resources';
  static args = idArg;
  static flags = {...nodeFlags, workspace: Flags.string({multiple:true,multipleNonGreedy:true}), revision: Flags.integer({min:0})};
  async run() {
    const {args,flags}=await this.parse(TerminalAuthorize);
    return authorizeTerminal(args.id, command=>this.request(flags['data-dir'],command), {
      workspaces:flags.workspace,revision:flags.revision,
      interactive:!!(process.stdin.isTTY && process.stderr.isTTY && !flags.json && !flags['no-interactive']),
    });
  }
}
class TerminalRevoke extends LocalCommand {
  static summary = '撤销这个 Agent 的个人终端访问权限';
  static description = 'Revoke owner-only terminal access';
  static args = idArg;
  static flags = nodeFlags;
  async run() {
    const {args,flags}=await this.parse(TerminalRevoke);
    return revokeTerminal(args.id,command=>this.request(flags['data-dir'],command));
  }
}
class TerminalList extends LocalCommand {
  static summary = '查看个人终端授权和工作台连接';
  static description = 'List owner-only grants and terminal link status';
  static flags = nodeFlags;
  async run() {
    const {flags}=await this.parse(TerminalList);
    const status = await this.terminalStatus(flags['data-dir'],!flags.json);
    return flags.json ? status : { ...status, directory: flags['data-dir'] };
  }
}
class ExecutionAuthorize extends LocalCommand {
  static summary = '允许工作台在指定工作区调度这个 Agent';
  static description='Authorize a registered Agent and its workspaces for task execution on the paired console'; static args=idArg;
  static flags={...common,'interactive-terminal':Flags.boolean({description:'Allow the device owner to operate the registered Claude Code or Codex CLI interactively in these workspaces'}),'tool-profile':Flags.string({options:['fixed_files_v1','workspace_development_v1'],description:'Versioned local tool permissions; development requires native Bridge support'}),'agent-revision':Flags.integer({required:true,min:1}),revision:Flags.integer({default:0,min:0,description:'Current execution grant revision; 0 for the first grant'}),workspace:Flags.string({required:true,multiple:true,multipleNonGreedy:true})};
  async run(){const{args,flags}=await this.parse(ExecutionAuthorize);return this.request(flags['data-dir'],{operation:'execution.authorize',payload:{...(flags['interactive-terminal']?{interactiveTerminal:true}:{}),...(flags['tool-profile']?{toolProfile:parseToolProfile(flags['tool-profile'])}:{}),registrationId:args.id,agentRevision:flags['agent-revision'],expectedRevision:flags.revision,workspaceIds:flags.workspace}});}
}
class ExecutionRevoke extends LocalCommand {
  static summary = '撤销执行授权，已有任务继续运行';
  static description='Revoke new remote executions; does not cancel existing tasks'; static args=idArg;
  static flags={...common,revision:Flags.integer({required:true,min:1})};
  async run(){const{args,flags}=await this.parse(ExecutionRevoke);return this.request(flags['data-dir'],{operation:'execution.revoke',payload:{registrationId:args.id,expectedRevision:flags.revision}});}
}
class ExecutionList extends LocalCommand {
  static summary = '查看本机授予的执行权限';
  static description='List local execution authorizations without native commands or paths';
  async run(){const{flags}=await this.parse(ExecutionList);return this.request(flags['data-dir'],{operation:'execution.list',payload:{}});}
}
class ObservationEnable extends LocalCommand {
  static summary = '在指定工作区开启本机会话的只读采集';
  static description = 'Enable background read-only session observation in explicitly selected workspaces (local only)';
  static args = idArg;
  static flags = {...common, 'agent-revision':Flags.integer({required:true,min:1}), revision:Flags.integer({default:0,min:0,description:'Current observation grant revision; 0 for the first grant'}), workspace:Flags.string({required:true,multiple:true,multipleNonGreedy:true}), 'codex-hooks':Flags.boolean({default:false,description:'Observe explicitly trusted Codex lifecycle hooks; no automatic discovery or native config edits'}), 'codex-socket':Flags.string({description:'Existing local Codex App Server Unix socket; observes only this instance, never starts it'}), 'include-titles':Flags.boolean({default:false,description:'Allow collecting native session names, which may contain prompt text'})};
  async run(){const{args,flags}=await this.parse(ObservationEnable);return this.request(flags['data-dir'],{operation:'observation.enable',payload:{registrationId:args.id,agentRevision:flags['agent-revision'],expectedRevision:flags.revision,workspaceIds:flags.workspace,includeTitles:flags['include-titles'],...(flags['codex-hooks']?{codexHooks:true}:{}),...(flags['codex-socket']?{codexSocketPath:flags['codex-socket']}:{})}});}
}
class ObservationHookConfig extends LocalCommand {
  static summary = '生成供手动合并的 Codex 钩子配置';
  static description = 'Print hooks.json for an enabled local Codex hooks grant';
  static args = idArg;
  async run() {
    const {args, flags} = await this.parse(ObservationHookConfig);
    const result = await this.request(flags['data-dir'], {operation:'observation.inspect',
      payload:{registrationId:args.id,afterSessionId:null,limit:1}}) as {grant:{enabled:boolean;codexHooks?:boolean;revision:number}};
    if (!result.grant.enabled || !result.grant.codexHooks) throw new CliFailure('observation_not_enabled', 2);
    return codexHookConfig(flags['data-dir'], args.id, result.grant.revision);
  }
}
class ObservationDisable extends LocalCommand {
  static summary = '关闭只读采集并清除该授权的本机会话缓存';
  static description = 'Stop local session observation and clear its cached session metadata'; static args=idArg;
  async run(){const{args,flags}=await this.parse(ObservationDisable);return this.request(flags['data-dir'],{operation:'observation.disable',payload:{registrationId:args.id}});}
}
class ObservationInspect extends LocalCommand {
  static summary = '查看已采集的本机会话状态';
  static description = 'Inspect cached local session states; does not start or resume Agent tasks'; static args=idArg;
  static flags={...common,after:Flags.string(),limit:limitFlag};
  async run(){const{args,flags}=await this.parse(ObservationInspect);return this.request(flags['data-dir'],{operation:'observation.inspect',payload:{registrationId:args.id,afterSessionId:flags.after??null,limit:flags.limit}});}
}
class ObservationList extends LocalCommand {
  static summary = '列出本机的会话采集授权';
  static description = 'List local observation grants without paths, credentials or session contents';
  async run(){const{flags}=await this.parse(ObservationList);return this.request(flags['data-dir'],{operation:'observation.list',payload:{}});}
}
class PlatformPair extends LocalCommand {
  static summary = '向工作台发起设备配对';
  static description='Pair this node with Agent Console; credentials stay on the device';
  static flags={...common,url:Flags.string({required:true}),name:Flags.string({required:true}),'allow-loopback':Flags.boolean({default:false,description:'Allow HTTP only to a loopback development server'})};
  async run(){const{flags}=await this.parse(PlatformPair);return this.request(flags['data-dir'],{operation:'platform.pair',payload:{origin:flags.url,name:flags.name,allowLoopback:flags['allow-loopback']}});}
}
class PlatformInspect extends LocalCommand {
  static summary = '查看工作台对本次配对的审批结果';
  static description='Read the platform pairing approval; never prints device credentials';
  async run(){const{flags}=await this.parse(PlatformInspect);return this.request(flags['data-dir'],{operation:'platform.inspect',payload:{}});}
}
class PlatformStatus extends LocalCommand {
  static summary = '查看设备绑定和凭据续期状态';
  static description='Read locally stored device binding and credential-renewal status';
  async run(){const{flags}=await this.parse(PlatformStatus);return this.request(flags['data-dir'],{operation:'platform.status',payload:{}});}
}
class PlatformForget extends LocalCommand {
  static summary = '清除本机配对凭据。要撤销设备，请在工作台操作';
  static description='Forget local platform credentials; revoke the device in the web UI to invalidate copies';
  async run(){const{flags}=await this.parse(PlatformForget);return this.request(flags['data-dir'],{operation:'platform.forget',payload:{}});}
}
export const COMMANDS = {
  setup: Setup,
  runtime:RuntimeInfo,
  'execution:authorize':ExecutionAuthorize,'execution:revoke':ExecutionRevoke,'execution:list':ExecutionList,
  'terminal:authorize':TerminalAuthorize,'terminal:revoke':TerminalRevoke,'terminal:list':TerminalList,
  'platform:pair':PlatformPair,'platform:inspect':PlatformInspect,'platform:status':PlatformStatus,'platform:forget':PlatformForget,
  'observe:hook-config':ObservationHookConfig,'observe:enable':ObservationEnable,'observe:disable':ObservationDisable,'observe:inspect':ObservationInspect,'observe:list':ObservationList,
  'skills:register':SkillRegister, 'skills:disable':SkillDisable, 'skills:list':SkillList,
  doctor: Doctor,
  'operations:inspect': OperationInspect,
  'daemon:upgrade': DaemonUpgrade, 'daemon:uninstall': DaemonUninstall, 'daemon:install': DaemonInstall, 'daemon:start': DaemonStart, 'daemon:stop': DaemonStop, 'daemon:status': DaemonStatus,
  'workspaces:register': WorkspaceRegister, 'workspaces:list': WorkspaceList, 'workspaces:inspect': WorkspaceInspect, 'workspaces:disable': WorkspaceDisable,
  'agents:register': AgentRegister, 'agents:inspect': AgentInspect, 'agents:disable': AgentDisable, 'agents:enable': AgentEnable, 'agents:unregister': AgentUnregister, 'agents:refresh': AgentRefresh, 'agents:recover': AgentRecover, 'agents:list': AgentList,
  'agents:doctor': AgentDoctor,
  'agents:verify-sandbox': AgentVerifySandbox,
  'agents:runtime:configure': AgentRuntimeConfigure,'agents:runtime:inspect': AgentRuntimeInspect,
  'tasks:list': TaskList, 'tasks:attempts': TaskAttempts, 'tasks:cancel': TaskCancel, 'tasks:inspect': TaskInspect, logs: TaskLogs, 'starts:inspect': StartInspect,
};
