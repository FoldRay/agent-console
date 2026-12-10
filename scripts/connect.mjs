import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultNodeDirectory } from '../apps/cli/src/runtime.ts';
import { resolveRegistration } from '../apps/cli/src/agent-register.ts';
import { authorizeTerminal } from '../apps/cli/src/terminal.ts';
import { sameExecutionTarget } from '../packages/contracts/src/index.ts';
import { connectDaemonControl, readDaemonDescriptor } from '../packages/local-runtime/src/index.ts';

const usage = 'pnpm connect <codex|claude> <workspace> --access <terminal|tasks|both> [--executable <file>] [--data-dir <directory>]';
async function main() {
  const {positionals, values} = parseArgs({allowPositionals:true, options:{
    access:{type:'string'}, executable:{type:'string'}, 'data-dir':{type:'string'}, help:{type:'boolean'},
  }});
  if (values.help) { console.log(usage); return; }
  const [kind, path] = positionals;
  if (positionals.length !== 2 || !['codex','claude'].includes(kind) || !['terminal','tasks','both'].includes(values.access)) throw Error(usage);
  if (process.platform === 'win32' && values.access !== 'tasks') throw Error('交互终端需要 macOS 或 Linux。Windows 节点请使用 --access tasks。');
  const workspace = realpathSync(path);
  if (!statSync(workspace).isDirectory()) throw Error('请选择工作区目录。');
  const git = spawnSync('git', ['-C',workspace,'rev-parse','--show-toplevel'], {encoding:'utf8', windowsHide:true});
  const gitRoot = git.status === 0 && realpathSync(git.stdout.trimEnd()) === workspace;
  const label = basename(workspace).toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,28) || 'project';
  const workspaceId = label + '-' + createHash('sha256').update(workspace).digest('hex').slice(0,10);
  const directory = values['data-dir'] ? join(resolve(values['data-dir']), 'node') : defaultNodeDirectory();
  const client = await connectDaemonControl(readDaemonDescriptor(directory), 20000);
  const request = command => client.request(command);
  try {
    const platform = await request({operation:'platform.status', payload:{}});
    if (platform.state !== 'paired' || !platform.device) throw Error('请先启动 Agent Console，等待本机节点完成配对。');
    const target = {origin:platform.origin, teamId:platform.device.teamId, ownerSubject:platform.device.ownerSubject, deviceId:platform.device.id};
    const scopes = values.access === 'both' ? ['terminal', 'tasks'] : [values.access];
    const registrations = await Promise.all(scopes.map(scope => resolveRegistration(kind, {
      'data-dir':directory, id:kind+'-'+workspaceId+'-'+scope, workspace:[workspaceId],
      executable:values.executable && resolve(values.executable),
    }, request)));
    await request({operation:'workspace.register', payload:{workspaceId, repository:workspace, kind:gitRoot?'git':'directory'}});
    for (const [index, registration] of registrations.entries()) {
      const agent = await request({operation:'agent.register', payload:registration});
      const id = agent.registrationId;
      const scope = scopes[index];
      if (!agent.enabled || agent.removal) throw Error('Agent 登记已停用 · ' + id);
      const terminal = scope === 'terminal' ? await request({operation:'terminal.list', payload:{}}) : undefined;
      if (terminal?.personalEntryPolicy !== 'registered_command' && agent.probe.status !== 'entry_checked') {
        throw Error('Agent 任务接口检查未通过 · ' + id + ' · ' + (agent.probe.diagnostic ?? agent.probe.status));
      }
      if (scope === 'terminal') {
        const prior = terminal.grants.find(grant => grant.registrationId === id);
        await authorizeTerminal(id, request, {workspaces:[workspaceId], revision:prior?.revision ?? 0, interactive:false});
      } else {
        const grants = await request({operation:'execution.list', payload:{}});
        const prior = grants.find(grant => grant.registrationId === id);
        const current = prior?.enabled && prior.agentRevision === agent.revision && sameExecutionTarget(prior.target,target)
          && prior.workspaceIds.length === 1 && prior.workspaceIds[0] === workspaceId;
        if (!current) await request({operation:'execution.authorize', payload:{
          registrationId:id, agentRevision:agent.revision, expectedRevision:prior?.revision ?? 0, expectedTarget:target, workspaceIds:[workspaceId],
        }});
      }
      console.log((scope === 'terminal' ? '已授权交互终端  ' : '已授权任务调度  ') + id);
    }
  } finally { client.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
