import { constants, accessSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { workspaceSourceKind } from '@agent-console/local-runtime';
import { CliFailure } from './errors.ts';
import { clientRuntime } from './runtime.ts';
import { parseSetupPlan, readSetupPlan } from './setup.ts';
import type { setupNode } from './setup.ts';
import { display, webApprovalText } from './setup-output.ts';

type Plan = ReturnType<typeof parseSetupPlan>;
type Options = Parameters<typeof setupNode>[2];
type Result = Awaited<ReturnType<typeof setupNode>>;
type Choice = { name: string; value: string };
export interface WizardUI {
  input(message: string, initial?: string, validate?: (value: string) => true | string): Promise<string>;
  choose(message: string, choices: Choice[]): Promise<string>;
  many(message: string, choices: Choice[]): Promise<string[]>;
  confirm(message: string): Promise<boolean>;
  write(message: string): void;
}
const clean = (value: string) => value.length > 0 && value.length <= 4096 && display(value) === value;
function pathCheck(value: string, folder = false): true | string {
  if (!clean(value) || !isAbsolute(value)) return '请输入绝对路径';
  try { const stat = statSync(value); return (folder ? stat.isDirectory() : stat.isFile()) || (folder ? '目录不存在' : '文件不存在'); }
  catch { return '路径不可访问'; }
}
export function agentPathCheck(value: string): true | string {
  return /\.(cmd|bat)$/i.test(value) ? '请使用可执行文件或 Node 入口' : pathCheck(value);
}
const idCheck = (value: string): true | string => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) || '使用字母、数字、点、下划线、冒号或短横线，最多128字符';
function argsCheck(value: string): true | string {
  try { const args: unknown = JSON.parse(value); return Array.isArray(args) && args.length <= 16 && args.every(v => typeof v === 'string' && v.length <= 4096 && !v.includes('\0')) || '请输入字符串数组，例如 ["/absolute/path/cli.js"]'; }
  catch { return '请输入合法的 JSON 字符串数组'; }
}
/** Suggestions only: never execute a PATH candidate or parse shell launchers. */
export function suggestAgent(name: 'codex' | 'claude', env = process.env): string | undefined {
  for (const directory of (env.PATH ?? '').split(delimiter).slice(0, 256)) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, name + (process.platform === 'win32' ? '.exe' : ''));
    try {
      if (!clean(path) || !statSync(path).isFile()) continue;
      accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      // Keep the stable launcher across upgrades. The daemon fingerprints and checks its current target.
      return path;
    } catch { /* Not an available candidate. */ }
  }
}
export async function collectSetupPlan(ui: WizardUI, runtime = clientRuntime()): Promise<Plan> {
  ui.write('Agent Console 设备接入\n后台服务会在登录系统后自动启动，注销后可能停止。');
  const origin = await ui.input('Agent Console 平台地址（例如 http://127.0.0.1:4370）', undefined, value => {
    try { const url = new URL(value); return clean(value) && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) || '使用 HTTPS 平台地址，HTTP 仅用于本机'; } catch { return '请输入完整平台地址'; }
  });
  const url = new URL(origin);
  const allowLoopback = url.protocol === 'http:';
  const name = await ui.input('设备显示名称', hostname(), value => clean(value) && value === value.trim() && value.length <= 80 && !/[\u202a-\u202e\u2066-\u2069]/.test(value) || '请输入1～80字符的名称');
  const mode = await ui.choose('后台服务', [
    ...(runtime.distribution !== 'workspace_development' ? [{ name: '安装当前版本的用户后台服务', value: 'bundled' }] : []),
    { name: '复用已经运行的 Fleet daemon', value: 'existing' },
    { name: '指定稳定的 Node 与 daemon 安装路径', value: 'explicit' },
  ]);
  let service: Plan['service'] = null;
  if (mode === 'bundled') service = { node: runtime.node, entry: runtime.daemonEntry };
  if (mode === 'explicit') service = { node: await ui.input('Node 可执行文件绝对路径', undefined, value => pathCheck(value)), entry: await ui.input('daemon 入口绝对路径', undefined, value => pathCheck(value)) };
  const workspaces: Plan['workspaces'] = [];
  while (workspaces.length < 32 && await ui.confirm(workspaces.length ? '继续添加工作区？' : '添加允许 Agent 使用的工作区？')) {
    const workspaceId = await ui.input('工作区 ID', `work-${workspaces.length + 1}`, value => idCheck(value) === true && !workspaces.some(w => w.workspaceId === value) || '工作区 ID 不合法或已存在');
    const repository = realpathSync(await ui.input('工作区绝对路径（Git 仓库请选根目录）', undefined, value => {
      const valid = pathCheck(value, true);
      if (valid !== true) return valid;
      try {
        const path = realpathSync(value);
        accessSync(path, constants.R_OK);
        return !workspaces.some(w => w.repository === path) || '该工作区已添加';
      } catch { return '目录不可读取'; }
    }));
    const kind = workspaceSourceKind(repository);
    workspaces.push({ workspaceId, repository, kind });
  }
  const agents: Plan['agents'] = [];
  while (workspaces.length && agents.length < 32 && await ui.confirm(agents.length ? '继续添加 Agent？' : '登记本机 Agent？')) {
    const agentKind = await ui.choose('Agent 类型', [{ name: 'Codex', value: 'codex' }, { name: 'Claude Code', value: 'claude' }]) as 'codex' | 'claude';
    const registrationId = await ui.input('Agent 注册 ID', agentKind, value => idCheck(value) === true && !agents.some(a => a.registrationId === value) || '注册 ID 不合法或已存在');
    ui.write('仅建议 PATH 中的入口，版本与能力由 daemon 在确认后检测。Windows 的 .cmd/.bat 请改填 Node 路径并在参数中指定 CLI.js。');
    const file = await ui.input('Agent 可执行文件绝对路径', suggestAgent(agentKind), agentPathCheck);
    const args = await ui.input('可选入口参数（JSON 数组；不要填写账号密钥）', '[]', argsCheck);
    const workspaceIds = await ui.many('允许该 Agent 使用的工作区（至少一个）', workspaces.map(w => ({ name: `${w.workspaceId} · ${display(w.repository)}`, value: w.workspaceId })));
    const publication = await ui.choose('发布范围', [{ name: '仅登记，暂不允许平台执行', value: 'register' }, { name: '发布文件任务，按任务输出清单授权', value: 'files' }]);
    agents.push({ registrationId, agentKind, nativeCommand: { file, args: JSON.parse(args) }, workspaceIds, execution: publication === 'files' });
  }
  return parseSetupPlan({ version: 1, platform: { origin: url.origin, name, allowLoopback }, service, workspaces, agents });
}
function review(ui: WizardUI, plan: Plan, saved: boolean, runtime = clientRuntime()) {
  const lines = [saved ? '继续已有接入计划' : '核对接入计划',
    '  设备  ' + display(plan.platform.name), '  平台  ' + display(plan.platform.origin)];
  if (!plan.service) lines.push('  服务  复用正在运行的后台服务');
  else if (plan.service.node === runtime.node && plan.service.entry === runtime.daemonEntry && runtime.distribution !== 'workspace_development') {
    lines.push('  服务  Fleet ' + display(runtime.version) + ' 随包的用户服务');
  } else {
    lines.push('  Node  ' + display(plan.service.node), '  服务  ' + display(plan.service.entry));
  }
  if (plan.workspaces.length) lines.push('', '工作区');
  for (const w of plan.workspaces) {
    const kind = w.kind === 'directory' ? '普通目录 · 任务使用目录快照' : 'Git 仓库 · 任务使用已提交的版本';
    lines.push(`  ${w.workspaceId}  ${kind}`, '    ' + display(w.repository));
  }
  lines.push('', plan.agents.length ? 'Agent' : '未选择 Agent，暂不接收任务。');
  for (const a of plan.agents) {
    const name = a.agentKind === 'claude' ? 'Claude Code' : 'Codex';
    const scope = a.execution ? '允许文件任务' : '仅登记，不授权执行';
    lines.push(`  ${display(a.registrationId)}  ${name} · ${scope} · ${a.workspaceIds.join('、')}`,
      `    ${display(a.nativeCommand.file)}（${a.nativeCommand.args.length} 个启动参数）`);
  }
  ui.write(lines.join('\n'));
}
export async function runSetupWizard(directory: string, options: Options, deps: { ui: WizardUI; run: (plan: Plan, options: Options) => Promise<Result>; runtime?: ReturnType<typeof clientRuntime> }): Promise<Result> {
  const root = resolve(directory), path = join(root, 'setup-plan.json'), saved = existsSync(path);
  if (saved && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw new CliFailure('invalid_setup_config', 2);
  const plan = saved ? readSetupPlan(path) : await collectSetupPlan(deps.ui, deps.runtime);
  const serialized = JSON.stringify(plan, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > 262144) throw new CliFailure('invalid_setup_config', 2);
  review(deps.ui, plan, saved, deps.runtime);
  if (!await deps.ui.confirm(saved ? '按以上计划继续接入？' : '保存以上计划并开始接入？')) throw new CliFailure('interrupted', 130);
  if (!saved) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try { writeFileSync(path, serialized, { flag: 'wx', mode: 0o600, flush: true }); }
    catch { throw new CliFailure('setup_plan_write_failed', 2); }
  }
  if (!saved) deps.ui.write(`计划已保存到 ${display(path)}\n中断后运行原来的 fleet setup 命令继续。`);
  let result = await deps.run(plan, options);
  if (result.state === 'awaiting_web_approval') deps.ui.write(webApprovalText(result));
  while (result.state === 'awaiting_web_approval') {
    await pause(2000);
    result = await deps.run(plan, options);
  }
  return result;
}
export async function terminalWizardUI(): Promise<WizardUI> {
  const { input, select, checkbox, confirm } = await import('@inquirer/prompts');
  const context = { input: process.stdin, output: process.stderr };
  return {
    input: (message, initial, validate) => input({ message, ...(initial === undefined ? {} : { default: initial }), ...(validate ? { validate } : {}) }, context),
    choose: (message, choices) => select({ message, choices }, context),
    many: (message, choices) => checkbox({ message, choices, required: true }, context),
    confirm: message => confirm({ message, default: false }, context),
    write: message => { process.stderr.write(message + '\n'); },
  };
}
