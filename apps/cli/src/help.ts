import { COMMANDS } from './commands.ts';

type CommandType = (typeof COMMANDS)[keyof typeof COMMANDS];
const commands = new Map<string, CommandType>(Object.entries(COMMANDS));
const words = (id: string) => id.replaceAll(':', ' ');
const nested = (id: string, group: string) => id.startsWith(group + ':');
const isGroup = (id: string) => id !== '' && [...commands.keys()].some(key => nested(key, id));
const helpFlags = new Set(['-h', '--help', '--json', '--no-interactive', '--version']);

/** Undefined means ordinary execution; null means an unknown help topic. */
export function helpTopic(argv: string[], beforeSeparator: string[]): string | undefined | null {
  const tokens = beforeSeparator.filter(token => !helpFlags.has(token));
  const alias = tokens[0] === 'help';
  const requested = alias || beforeSeparator.includes('-h') || beforeSeparator.includes('--help');
  const parts = alias ? tokens.slice(1) : tokens;
  const id = parts.join(':');
  if (!requested) {
    if (argv.length !== beforeSeparator.length || beforeSeparator.some(v => v.startsWith('-') && !helpFlags.has(v))) return undefined;
    return (!id || isGroup(id)) ? id : undefined;
  }
  if (!id || commands.has(id) || isGroup(id)) return id;
  // A normal command may already have positional arguments or options when -h is added.
  if (!alias) {
    for (const candidate of commands.keys())
      if (candidate.split(':').every((part, index) => parts[index] === part)) return candidate;
  }
  return null;
}

const topics: Record<string, string> = {
  platform: '设备配对和平台连接', daemon: '安装、启动和管理后台服务',
  workspaces: '登记和管理工作区', agents: '管理本机的 Codex 和 Claude Code',
  'agents:runtime': '查看和配置 Agent 的运行时读取权限',
  terminal: '开通和管理个人网页终端', execution: '管理 Agent 任务授权', observe: '检查本机会话记录',
  tasks: '查看任务、执行记录或请求取消', skills: '管理可同步的本机技能',
  operations: '查询服务管理请求', starts: '查询任务启动回执',
};

// Labels only. The catalogue determines which options exist, their type, and whether they are required or repeatable.
type Keys<T> = T extends unknown ? keyof T : never;
type FlagName = Keys<CommandType['flags']>;
const labels = {
  'data-dir': ['dir', '本机节点的数据目录。后续命令使用同一目录'],
  json: ['', '输出一份 JSON，供脚本读取'],
  'no-interactive': ['', '关闭交互提示'],
  config: ['file', '从 JSON 配置文件连接。非交互模式下必填'],
  timeout: ['seconds', '最多等待多少秒'],
  id: ['id', '为本次 Agent 登记指定 ID'],
  executable: ['path', '本机 Agent 可执行文件的绝对路径'],
  workspace: ['id', '工作区 ID'], arg: ['value', '传给 Agent 的启动参数，以短横线开头时写作 --arg=value'],
  path: ['path', '要登记的工作区路径'], kind: ['type', '工作区类型，默认 git'],
  revision: ['n', '要修改的记录的当前修订号'], 'agent-revision': ['n', 'Agent 登记的当前修订号'],
  after: ['cursor', '从指定游标之后继续读取'], limit: ['n', '每页最多返回多少条'],
  apply: ['', '执行恢复计划，省略时仅查看计划'], execution: ['', '恢复原任务授权'],
  terminal: ['', '仅恢复原个人终端授权'],
  observation: ['', '恢复原会话观察授权'],
  'refresh-runtime': ['', '重新核验运行时读取路径'],
  'allow-model': ['', '允许本次 Claude 沙箱验证调用模型，最多 2 轮、120 秒'],
  model: ['name', '本次验证使用的 Claude 模型'],
  read: ['path', '允许读取的绝对路径'], clear: ['', '清空已授权的读取路径'],
  agent: ['id', '按 Agent 登记 ID 筛选'], attempt: ['id', '指定一次任务执行的 ID'],
  'request-id': ['id', '取消请求的唯一 ID，重试同一请求时沿用'],
  node: ['path', '稳定安装目录下 Node 可执行文件的绝对路径'],
  entry: ['path', '后台服务入口的绝对路径，可通过 pnpm fleet runtime 查看'],
  wait: ['', '等待服务完成启动或停止'], 'migrate-data': ['', '允许升级时迁移受支持的旧数据'],
  directory: ['dir', '技能在工作区内的目录'],
  'interactive-terminal': ['', '在任务权限外，同时开放所有者终端'],
  'tool-profile': ['profile', '本次授权使用的工具权限配置'],
  'codex-hooks': ['', '采集已由你信任的 Codex 钩子事件'],
  'codex-socket': ['path', '已运行的 Codex App Server 的本地套接字'],
  'include-titles': ['', '允许采集可能包含用户请求的会话标题'],
  url: ['url', 'Agent Console 工作台的地址'], name: ['name', '工作台中显示的设备名称'],
  'allow-loopback': ['', '允许开发环境通过 HTTP 连接本机回环地址'],
} satisfies Record<FlagName, readonly [string, string]>;

type Row = [string, string];
function rows(items: Row[]): string[] {
  const width = Math.max(...items.map(([label]) => label.length));
  return items.map(([label, text]) => '  ' + label.padEnd(width + 3) + text);
}
function children(id: string): string[] {
  return [...new Set([...commands.keys()].filter(k => !id || nested(k, id))
    .map(k => k.slice(id ? id.length + 1 : 0).split(':')[0]!))];
}
const dataDir = '".agent-console/node"';
const firstConnection = 'pnpm fleet setup --data-dir ' + dataDir;
const registerHints: Record<string, string> = {
  id: '指定其他登记 ID，默认 codex 或 claude',
  executable: '指定绝对路径，默认从 PATH 查找 codex 或 claude',
  workspace: '用 pnpm fleet workspaces list 查看可用 ID，只有一个可用工作区时自动选用',
};
const examples: Record<string, string> = {
  setup: firstConnection, doctor: 'pnpm fleet doctor',
  'daemon:status': 'pnpm fleet daemon status',
  'platform:status': 'pnpm fleet platform status --data-dir ' + dataDir,
  'agents:list': 'pnpm fleet agents list',
  'agents:recover': 'pnpm fleet agents recover <登记ID>',
  'agents:doctor': 'pnpm fleet agents doctor',
};

function rootHelp(): string {
  const entries = children('');
  const direct: Row[] = entries.filter(k => k !== 'setup' && commands.has(k)).map(k => {
    const ctor = commands.get(k)!;
    const hasRequiredArgs = Object.values(ctor.args ?? {}).some(arg => arg.required);
    return ['pnpm fleet ' + k + (hasRequiredArgs ? ' --help' : ''), ctor.summary];
  });
  const groups = Object.keys(topics).filter(key => entries.includes(key));
  return ['Agent Console · 本机节点客户端', '', '连接本机 Agent', '  pnpm connect codex <工作目录> --access both',
    '', '常用命令', ...rows([['pnpm fleet workspaces list', '查看可用工作区的 ID 和路径'],
      ['pnpm fleet agents list', '查看登记和各工作区的终端状态'],
      ['pnpm fleet tasks list', '查看本机任务和执行状态'],
      ...direct]),
    '', '命令组', ...rows(groups.map(k => [k, topics[k]!])), '',
    '查看一组命令     pnpm fleet daemon --help',
    '查看命令用法     pnpm fleet setup --help',
    '查看版本         pnpm fleet --version',
    '脚本读取帮助     pnpm fleet --help --json'].join('\n');
}

function describeCommand(id: string, ctor: CommandType) {
  const args = Object.entries(ctor.args ?? {}).map(([name, arg]) => ({
    name, required: arg.required ?? false, description: argumentDescription(id, name),
    ...(id === 'agents:register' && name === 'kind' && {requiredWhenNonInteractive: true}),
    ...(arg.options?.length && {options: arg.options}),
  }));
  const flags = Object.entries(ctor.flags).map(([key, flag]) => {
    const [valueName, hint] = labels[key as FlagName];
    const description = key === 'data-dir' && !flag.required ? '指定其他节点目录，默认 ' + dataDir
      : id === 'terminal:authorize' && key === 'workspace' ? '指定该 Agent 已登记的工作区 ID，只有一个时自动选用'
      : id === 'agents:register' ? registerHints[key] ?? hint
      : key === 'revision' && flag.default === 0 ? '授权记录的当前修订号，首次授权使用 0' : hint;
    const takesValue = flag.type === 'option';
    return {
      name: '--' + key, type: flag.type, required: flag.required ?? false, description,
      ...(id === 'setup' && key === 'config' && {requiredWhenNonInteractive: true}),
      ...(takesValue && {valueName, multiple: flag.multiple ?? false}),
      ...(takesValue && flag.options?.length && {options: flag.options}),
      ...(typeof flag.default === 'number' || typeof flag.default === 'string' || typeof flag.default === 'boolean' ? {default: flag.default} : {}),
      ...('min' in flag && typeof flag.min === 'number' && {min: flag.min}),
      ...('max' in flag && typeof flag.max === 'number' && {max: flag.max}),
      ...(flag.dependsOn?.length && {dependsOn: flag.dependsOn.map((k: string) => '--' + k)}),
      ...(flag.exclusive?.length && {exclusive: flag.exclusive.map((k: string) => '--' + k)}),
    };
  });
  return {command: words(id), summary: ctor.summary, description: ctor.description, args, flags};
}

type CommandInfo = ReturnType<typeof describeCommand>;
function flagLabel(flag: CommandInfo['flags'][number]) {
  return flag.name + (flag.valueName ? ' <' + flag.valueName + '>' : '');
}
function flagNotes(flag: CommandInfo['flags'][number]) {
  const notes = [flag.description];
  if (flag.multiple) notes.push('可重复');
  if (flag.options?.length) notes.push('可选 ' + flag.options.join('、'));
  if (flag.default !== undefined) notes.push('默认 ' + flag.default);
  if (flag.min !== undefined && flag.max !== undefined) notes.push('范围 ' + flag.min + '–' + flag.max);
  else if (flag.min !== undefined) notes.push('最小 ' + flag.min);
  if (flag.dependsOn) notes.push('需同时使用 ' + flag.dependsOn.join('、'));
  if (flag.exclusive) notes.push('不能与 ' + flag.exclusive.join('、') + ' 同用');
  return notes.join('，');
}
function usageParts(info: CommandInfo) {
  return ['fleet ' + info.command, ...info.args.map(a => argumentLabel(a.name, a.required)),
    ...info.flags.filter(f => f.required).map(flagLabel), '[选项]'];
}
function commandUsage(id: string) {
  const ctor = commands.get(id);
  return ctor ? usageParts(describeCommand(id, ctor)).join(' ') : ['fleet', words(id), '<子命令>', '[选项]'].filter(Boolean).join(' ');
}
export function argumentHelp(id: keyof typeof COMMANDS, tokens: string[]) {
  const info = describeCommand(id, COMMANDS[id]);
  const usage = 'pnpm ' + usageParts(info).join(' ');
  // Print definitions from the catalogue, never unexpected arguments or user-supplied option values.
  const supplied = new Set(tokens.map(token => token.split('=', 1)[0]));
  const relevant = info.flags.filter(f => supplied.has(f.name) && (f.min !== undefined || f.options || f.exclusive || f.dependsOn));
  const lines = ['请核对命令参数。用法如下', '  ' + usage, ...relevant.map(f => '  ' + flagLabel(f) + '  ' + flagNotes(f)),
    '完整选项见 pnpm fleet ' + info.command + ' --help。'];
  return lines.join('\n');
}
export function machineHelp(id: string) {
  const catalogue = [...commands].filter(([key]) => !id || key === id || nested(key, id));
  return {usage: commandUsage(id), commands: catalogue.map(([key, ctor]) => {
    const info = describeCommand(key, ctor);
    return {...info, usage: usageParts(info).join(' ')};
  })};
}

function argumentLabel(name: string, required: boolean): string {
  return required ? '<' + name + '>' : '[' + name + ']';
}
function argumentDescription(id: string, name: string): string {
  if (name === 'kind') return '要登记的 Agent 类型，脚本和非交互终端必填';
  if (id === 'agents:doctor') return 'Agent 登记的完整 ID，省略时检查所有当前登记';
  const group = id.split(':')[0]!;
  const subject: Record<string, string> = {tasks:'任务',logs:'任务', agents:'Agent 登记',observe:'Agent 登记',execution:'Agent 登记',
    terminal:'Agent 登记',workspaces:'工作区',skills:'技能来源',operations:'服务管理请求',starts:'启动命令'};
  return (subject[group] ?? '资源') + '的完整 ID';
}

export function humanHelp(id: string): string {
  if (!id) return rootHelp();
  const ctor = commands.get(id);
  const name = 'pnpm fleet ' + words(id);
  if (!ctor) {
    const items = children(id);
    const helpRows: Row[] = items.map(word => {
      const child = id + ':' + word;
      return [word, commands.get(child)?.summary ?? topics[child]!];
    });
    return [name + '  ' + topics[id], '', '用法', '  ' + name + ' <子命令> [选项]', '', '子命令',
      ...rows(helpRows), '', '查看具体用法，例如 ' + name + ' ' + (items.includes('status') ? 'status' : items[0]) + ' --help。'].join('\n');
  }

  const info = describeCommand(id, ctor);
  const text = [name, ctor.summary, '', '用法'];
  const positional: Row[] = info.args.map(arg => [
    argumentLabel(arg.name, arg.required), arg.description + (arg.options?.length ? '，可选 ' + arg.options.join('、') : ''),
  ]);
  const required: Row[] = [], optional: Row[] = [], general: Row[] = [];
  for (const flag of info.flags) {
    const section = flag.required ? required : ['--json', '--no-interactive'].includes(flag.name) ? general : optional;
    section.push([flagLabel(flag), flagNotes(flag)]);
  }
  let line = '  ' + name;
  for (const part of usageParts(info).slice(1)) {
    if (line.length + part.length > 78) {text.push(line); line = '    ';}
    line += ' ' + part;
  }
  text.push(line);
  if (id === 'terminal:authorize') text.push('', '  pnpm fleet terminal authorize codex', '  pnpm fleet terminal authorize claude',
    '', '终端使用本机 CLI 的登录态和权限，工作区是启动目录。');
  if (id === 'execution:authorize') text.push('', '只开个人终端请用 pnpm fleet terminal authorize <id>。');
  if (id === 'agents:register') text.push('', '直接登记', '  pnpm fleet agents register codex', '  pnpm fleet agents register claude',
    '', '省略类型可在终端选择。登记不会授予平台执行权限。');
  if (positional.length) text.push('', '位置参数', ...rows(positional));
  if (required.length) text.push('', '必填选项', ...rows(required));
  text.push('', '可选项', ...rows([...optional, ...general, ['-h, --help', '查看本命令帮助']]));
  if (examples[id]) text.push('', '示例', '  ' + examples[id]);
  return text.join('\n');
}
