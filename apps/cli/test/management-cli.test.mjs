import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HostControlError } from '@agent-console/contracts';
import { createDaemonChannel } from '@agent-console/local-runtime/daemon-channel';

const bin = fileURLToPath(new URL('../bin/run.mjs',import.meta.url));
function cli(...args) {
  const result = spawnSync(process.execPath,[bin,...args],{encoding:'utf8',windowsHide:true});
  if (result.error) throw result.error;
  return result;
}

test('help exposes offline input constraints and accepts global mode flags before commands', () => {
  const query = cli('--json','--help');
  assert.equal(query.status,0);
  const {commands} = JSON.parse(query.stdout).data;
  const info = name => commands.find(command => command.command === name);
  const limit = info('tasks list').flags.find(f => f.name === '--limit');
  assert.deepEqual([limit.min,limit.max,limit.default],[1,64,32]);
  assert.equal(info('agents register').args[0].requiredWhenNonInteractive,true);
  assert.equal(info('setup').flags.find(f => f.name === '--config').requiredWhenNonInteractive,true);
  assert.ok(info('agents recover').flags.find(f => f.name === '--terminal').exclusive.includes('--execution'));
  assert.ok(info('workspaces list').usage.includes('workspaces list'));
  assert.equal(cli('--json','--no-interactive','runtime').stdout,cli('runtime','--no-interactive','--json').stdout);
  assert.match(cli('runtime').stdout,/^Agent Console /);
});

test('invalid arguments show the command usage without echoing arbitrary option values', () => {
  const bad = cli('--json','agents','refresh','--unknown=private-input');
  assert.equal(bad.status,2);
  assert.equal(bad.stderr,'');
  const {command,error} = JSON.parse(bad.stdout);
  assert.equal(command,'agents refresh');
  assert.equal(error.code,'invalid_arguments');
  assert.match(error.message,/pnpm fleet agents refresh <id> .*--revision/);
  assert.doesNotMatch(bad.stdout,/private-input/);
  const range = cli('tasks','list','--limit','65');
  assert.equal(range.status,2);
  assert.equal(range.stdout,'');
  assert.match(range.stderr,/--limit <n>.*1–64/);
  const separated = cli('runtime','--','--json');
  assert.equal(separated.status,2);
  assert.equal(separated.stdout,'');
});

test('offline queries report retryability, writes stay uncertain, diagnostics leave an absent node untouched', t => {
  const temp = mkdtempSync(join(tmpdir(),'console-cli-test-'));
  t.after(() => rmSync(temp,{recursive:true,force:true}));
  const directory = join(temp,'missing');
  for (const [args, retryable] of [[['workspaces','list'],true],[['terminal','authorize','codex'],false]]) {
    const result = cli('--json',...args,'--data-dir',directory);
    assert.equal(result.status,5);
    assert.equal(JSON.parse(result.stdout).error.retryable,retryable);
  }
  const status = cli('daemon','status','--data-dir',directory);
  assert.equal(status.status,0);
  assert.match(status.stdout,/本机节点 · 未连接/);
  const doctor = cli('doctor','--data-dir',directory);
  assert.equal(doctor.status,6);
  assert.match(doctor.stderr,/后台服务连接/);
  assert.equal(existsSync(directory),false);
});

test('local CLI reads hook configuration, reports an older daemon and sends each operation only once', async t => {
  const directory = mkdtempSync(join(tmpdir(),'console-control-test-'));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  let hooksEnabled = true;
  const calls = [];
  const channel = await createDaemonChannel(directory, ({operation}) => {
    calls.push(operation);
    if (operation === 'observation.inspect') return {grant:{enabled:hooksEnabled,codexHooks:true,revision:1}};
    throw new HostControlError('control_unavailable');
  });
  const invoke = (...args) => promisify(execFile)(process.execPath,[bin,...args,'--data-dir',directory],
    {encoding:'utf8',windowsHide:true});
  try {
    const hooks = ['observe','hook-config','codex'];
    const raw = JSON.parse((await invoke(...hooks)).stdout);
    assert.ok(raw.hooks.SessionStart);
    assert.deepEqual(JSON.parse((await invoke('--json',...hooks)).stdout).data,raw);
    hooksEnabled = false;
    await assert.rejects(invoke('--json',...hooks), error =>
      error.code === 2 && JSON.parse(error.stdout).error.code === 'observation_not_enabled');
    calls.length = 0;
    for (const [args,retryable] of [[['workspaces','list'],true],[['workspaces','disable','project'],false]]) {
      await assert.rejects(invoke('--json',...args), error => {
        const failure = JSON.parse(error.stdout).error;
        return error.code === 5 && failure.code === 'control_unavailable' && failure.retryable === retryable;
      });
    }
    assert.deepEqual(calls,['workspace.list','workspace.disable']);
    const file = join(directory,'daemon-control.json');
    const descriptor = JSON.parse(readFileSync(file,'utf8'));
    delete descriptor.workspaceList;
    writeFileSync(file,JSON.stringify(descriptor));
    await assert.rejects(invoke('--json','workspaces','list'), error => {
      const failure = JSON.parse(error.stdout).error;
      return error.code === 4 && failure.code === 'unsupported_operation' && failure.message.includes('workspaces inspect');
    });
    assert.equal(calls.length,2);
  } finally { await channel.close(); }
});
