import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeCodexSandboxProbe, codexDevelopmentSandbox } from '../src/codex-sandbox.ts';
const command = { command: ['node', '-e', 'console.log(1)'], cwd: '/fixture', timeoutMs: 100 };
function transport(frames) { const sent = []; return { sent, send: value => sent.push(value), messages: (async function* () { yield* frames; })() }; }
test('probe executes only a bounded command with exactly the development-turn policy', async () => {
 const t = transport([{ id: 1, result: {} }, { method: 'notice', params: {} }, { id: 2, result: { exitCode: 0, stdout: '{}', stderr: 'private text omitted' } }]);
 assert.deepEqual(await executeCodexSandboxProbe(t, command), { exitCode: 0, stdout: '{}' });
 assert.deepEqual(t.sent.map(r => r.method), ['initialize', 'initialized', 'command/exec']);
 assert.deepEqual(t.sent[2].params.sandboxPolicy, codexDevelopmentSandbox(command.cwd));
 assert.equal(t.sent[2].params.timeoutMs, 100); assert.equal(t.sent[2].params.outputBytesCap, 32768);
 assert.equal(t.sent.some(r => /thread|turn/.test(r.method)), false);
});
for (const [frames, error] of [
 [[{ id: 1, error: { message: 'private reason' } }], /native_rejected/],
 [[{ id: 2, result: {} }], /response_mismatch/],
 [[{ id: 1, method: 'approval', params: {} }], /unexpected_request/],
 [[{ id: 1, result: [] }], /protocol_invalid/],
 [[], /transport_closed/],
 [[{ id: 1, result: {} }, { id: 2, result: { exitCode: '0', stdout: '{}', stderr: '' } }], /result_invalid/],
 [[{ id: 1, result: {} }, { id: 2, result: { exitCode: 0, stdout: 'x'.repeat(32769), stderr: '' } }], /result_invalid/],
]) test(`probe rejects ${error.source} without accepting proof of isolation`, async () => {
 const t = transport(frames); await assert.rejects(executeCodexSandboxProbe(t, command), error);
});
test('probe timeout is bounded even when the native server never responds', async () => {
 const t = { send() {}, messages: { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) }; } } };
 await assert.rejects(executeCodexSandboxProbe(t, command), /sandbox_probe_timeout/);
});

test('restricted probe selects only its named profile instead of overriding it with legacy sandboxPolicy', async () => {
 const t = transport([{ id: 1, result: {} }, ...(process.platform==='linux'?[{id:2,result:{config:networkConfig('fleet_probe')}}]:[]),{ id: process.platform==='linux'?3:2, result: { exitCode: 0, stdout: '{}', stderr: '' } }]);
 await executeCodexSandboxProbe(t, { ...command, permissionProfile: 'fleet_probe' });
 assert.equal(t.sent.at(-1).params.permissionProfile, 'fleet_probe'); assert.equal('sandboxPolicy' in t.sent.at(-1).params, false);
});
test('native command failure exposes only fixed diagnostics, never native stderr contents', async () => {
 const t = transport([{ id: 1, result: {} }, { id: 2, result: { exitCode: 1, stdout: '', stderr: 'EPERM private contents' } }]);
 const result = await executeCodexSandboxProbe(t, command);
 assert.deepEqual(result.failure, { exitCode: 1, diagnostic: 'command_permission_denied' }); assert.equal(JSON.stringify(result).includes('private'), false);
});
test('process-local permission definition protects metadata and quotes paths without permitting special-root overrides', async () => {
 const { codexRestrictedPermissionArgs } = await import('../src/codex-sandbox.ts');
 const args = codexRestrictedPermissionArgs('fleet_test', '/fixture/a"b', ['/runtime/bin'],undefined,'darwin');
 assert.deepEqual(args.slice(2),['-c','default_permissions="fleet_test"']);
 assert.equal(args[0], '-c'); assert.match(args[1], /":root"="deny"/); assert.match(args[1], /":minimal"="read"/);
 assert.ok(args[1].includes(JSON.stringify('/fixture/a"b') + '="write"'));
 for (const name of ['.git', '.codex', '.agents', '.claude']) assert.ok(args[1].includes(JSON.stringify('/fixture/a"b/' + name) + '="read"'));
 assert.ok(codexRestrictedPermissionArgs('fleet_test', 'C:\\work', ['C:\\node'],undefined,'win32').length === 4);
 for (const path of ['/', ':root', 'relative', '/bad\npath']) assert.throws(() => codexRestrictedPermissionArgs('fleet_test', '/work', [path]), /invalid_permission_root/);
 assert.throws(() => codexRestrictedPermissionArgs('fleet_test.injected', '/work', []), /invalid_permission_profile/);
});

test('private temp root replaces conflicting TMPDIR denial without allowing another directory',async()=>{
 const {codexRestrictedPermissionArgs}=await import('../src/codex-sandbox.ts');
 const args=codexRestrictedPermissionArgs('fleet_temp','/work',[],'/user-temp/attempt');
 assert.ok(args[1].includes('"/user-temp/attempt"="write"'));assert.ok(args[1].includes('":root"="deny"'));assert.ok(args[1].includes('":slash_tmp"="deny"'));assert.ok(!args[1].includes(':tmpdir'));
 for(const path of ['/',':root','relative','/bad\npath'])assert.throws(()=>codexRestrictedPermissionArgs('fleet_temp','/work',[],path),/invalid_permission_root/);
});

// Protocol fixture shape captured from native config/read; not an isolation proof.
const networkConfig=(profile)=>({default_permissions:profile,permissions:{[profile]:{extends:null,network:{"enabled":true,"proxy_url":"http://127.0.0.1:0","enable_socks5":false,"socks_url":"socks5://127.0.0.1:0","enable_socks5_udp":false,"allow_upstream_proxy":false,"dangerously_allow_non_loopback_proxy":false,"dangerously_allow_all_unix_sockets":false,"mode":"limited","domains":{},"unix_sockets":{},"allow_local_binding":false,"mitm":null}}},features:{network_proxy:{"enabled":true,"domains":{},"unix_sockets":{},"allow_local_binding":false,"allow_upstream_proxy":false}}});

test('Linux policy enables a constrained HTTP proxy and closes unused ingress',async()=>{
 const {codexRestrictedPermissionArgs,codexNetworkConfigurationMatches}=await import('../src/codex-sandbox.ts');
 const args=codexRestrictedPermissionArgs('fleet_test','/work',[],undefined,'linux');
 assert.ok(args[1].includes('enable_socks5=false'));assert.ok(args[1].includes('enable_socks5_udp=false'));assert.match(args[5],/^features.network_proxy=/);
 const config=networkConfig('fleet_test');assert.equal(codexNetworkConfigurationMatches(config,'fleet_test','linux'),true);
 const mutations=[c=>c.features.network_proxy=false,c=>c.features.network_proxy.domains={'*':'allow'},c=>c.permissions.fleet_test.network.domains={'example.com':'allow'},c=>c.permissions.fleet_test.network.unix_sockets={'/run/test.sock':'allow'},c=>c.permissions.fleet_test.network.enabled=false,c=>c.permissions.fleet_test.network.enable_socks5=true,c=>c.permissions.fleet_test.network.enable_socks5_udp=true,c=>c.permissions.fleet_test.network.allow_upstream_proxy=true,c=>c.permissions.fleet_test.network.allow_local_binding=true,c=>c.permissions.fleet_test.network.dangerously_allow_all_unix_sockets=true,c=>c.permissions.fleet_test.network.proxy_url='http://0.0.0.0:0',c=>c.permissions.fleet_test.network.unknown=true,c=>c.permissions.fleet_test.extends=':workspace',c=>c.default_permissions='other'];
 for(const mutate of mutations){const altered=structuredClone(config);mutate(altered);assert.equal(codexNetworkConfigurationMatches(altered,'fleet_test','linux'),false);}
});
test('Linux probe checks effective policy before executing any command',{skip:process.platform!=='linux'},async()=>{
 const config=networkConfig('fleet_test');
 const t=transport([{id:1,result:{}},{id:2,result:{config}},{id:3,result:{exitCode:0,stdout:'{}',stderr:''}}]);
 await executeCodexSandboxProbe(t,{...command,permissionProfile:'fleet_test'});
 assert.deepEqual(t.sent.map(r=>r.method),['initialize','initialized','config/read','command/exec']);
 config.features.network_proxy.enabled=false;const denied=transport([{id:1,result:{}},{id:2,result:{config}}]);
 await assert.rejects(executeCodexSandboxProbe(denied,{...command,permissionProfile:'fleet_test'}),/sandbox_probe_network_policy_mismatch/);
 assert.ok(!denied.sent.some(r=>r.method==='command/exec'));
});

test('macOS shared temporary descendants remain denied alongside explicit private scratch',async()=>{
 const {codexRestrictedPermissionArgs}=await import('../src/codex-sandbox.ts');
 const profile=codexRestrictedPermissionArgs('fleet_temp','/work',['/runtime'],'/private/var/folders/attempt','darwin')[1];
 for(const root of ['/tmp','/private/tmp','/var/tmp','/private/var/tmp'])assert.ok(profile.includes(JSON.stringify(root+'/**')+'="deny"'));
 assert.ok(profile.includes('"/work"="write"'));assert.ok(profile.includes('"/private/var/folders/attempt"="write"'));
 for(const platform of ['linux','win32'])assert.ok(!codexRestrictedPermissionArgs('fleet_temp','/work',[],undefined,platform)[1].includes('/**'));
});

test('macOS rejects workspace and scratch roots covered by shared-temp denies before native startup',async()=>{
 const {codexRestrictedPermissionArgs}=await import('../src/codex-sandbox.ts');
 for(const root of ['/tmp','/private/tmp','/var/tmp','/private/var/tmp']){
  assert.throws(()=>codexRestrictedPermissionArgs('fleet_temp',root+'/work',[],undefined,'darwin'),/sandbox_shared_temp_workspace_unsupported/);
  assert.throws(()=>codexRestrictedPermissionArgs('fleet_temp','/work',[],root+'/scratch','darwin'),/sandbox_shared_temp_workspace_unsupported/);
 }
 assert.doesNotThrow(()=>codexRestrictedPermissionArgs('fleet_temp','/tmp/work',[],'/tmp/scratch','linux'));
});

test('macOS zsh temp prefix is passed through native shell policy without replacing other settings',async()=>{
 const {codexRestrictedPermissionArgs}=await import('../src/codex-sandbox.ts');
 const scratch='/private/var/folders/a"b/attempt';
 const args=codexRestrictedPermissionArgs('fleet_temp','/work',[],scratch,'darwin');
 assert.deepEqual(args.slice(-2),['-c','shell_environment_policy.set.TMPPREFIX='+JSON.stringify(scratch+'/zsh')]);
 assert.ok(!codexRestrictedPermissionArgs('fleet_temp','/work',[],undefined,'darwin').some(a=>a.includes('TMPPREFIX')));
 assert.ok(!codexRestrictedPermissionArgs('fleet_temp','/work',[],scratch,'linux').some(a=>a.includes('TMPPREFIX')));
});
