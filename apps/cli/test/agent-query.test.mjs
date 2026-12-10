import assert from 'node:assert/strict';
import test from 'node:test';
import { COMMANDS } from '../src/commands.ts';
import { defaultNodeDirectory } from '../src/runtime.ts';
import { workspaceTerminalStatus } from '../src/terminal.ts';

test('workspace status distinguishes pending delivery, withdrawal and legacy recovery', {skip:process.platform === 'win32'}, () => {
  const grant = {registrationId:'codex',workspaceIds:['sent','waiting'],enabled:true};
  const status = {grants:[grant],transport:{connected:true,sent:[{registrationId:'codex',workspaceId:'sent'}]}};
  const state = (workspace, options = {}) => workspaceTerminalStatus(status,'codex',workspace,
    options.directory ?? defaultNodeDirectory(),options.execution);
  assert.equal(state('sent'),'已发送到工作台');
  assert.equal(state('waiting'),'等待同步到工作台');
  assert.equal(state('other'),'个人终端尚未授权');
  status.transport.sent = [];
  status.transport.connected = false;
  assert.equal(state('waiting'),'等待连接工作台');
  grant.enabled = false;
  assert.equal(state('sent'),'个人终端授权已撤销');
  grant.diagnostic = 'execution_authorization_changed';
  assert.match(state('sent'),/pnpm fleet agents recover codex$/);
  assert.match(state('sent',{directory:'/tmp/custom node'}),/--data-dir '.*custom node'$/);
  status.transport.connected = true;
  status.transport.sent = [{registrationId:'codex',workspaceId:'sent',unavailable:'entry_changed'}];
  assert.doesNotMatch(state('sent',{execution:true}),/--apply --terminal/);
  grant.enabled = true;
  assert.match(state('sent'),/--apply --terminal$/);
  status.personalEntryPolicy = 'registered_command';
  assert.match(state('sent'),/命令当前不可执行/);
});

test('doctor follows every page, includes disabled registrations and reports all missing dependencies together', async () => {
  const command = Object.create(COMMANDS['agents:doctor'].prototype);
  command.parse = async () => ({args:{},flags:{'data-dir':'node'}});
  const visits = [];
  command.request = async (_directory,{operation,payload}) => {
    if (operation === 'agent.list') {
      assert.equal(payload.limit,64);
      if (payload.afterRegistrationId === null) return {
        items:[{registrationId:'a',enabled:false},{registrationId:'b',removal:{}}],nextAfterRegistrationId:'b',
      };
      assert.equal(payload.afterRegistrationId,'b');
      return {items:[{registrationId:'c',enabled:true}],nextAfterRegistrationId:null};
    }
    assert.equal(operation,'agent.environment');
    visits.push(payload.registrationId);
    return {status:payload.registrationId === 'a' ? 'action_required' : 'not_applicable'};
  };
  await assert.rejects(command.run(), error => {
    assert.equal(error.message,'agent_environment_action_required');
    assert.deepEqual(error.details.items,[
      {registrationId:'a',status:'action_required'}, {registrationId:'c',status:'not_applicable'},
    ]);
    return true;
  });
  assert.deepEqual(visits,['a','c']);
});
