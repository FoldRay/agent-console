import test from 'node:test';import assert from 'node:assert/strict';import {resolve} from 'node:path';
import {claudeReadDenyPaths,claudeDevelopmentSettings,inspectClaudeDevelopmentSettings,readClaudeDevelopmentSettings} from '../src/claude-settings.ts';
const expected=claudeDevelopmentSettings(resolve('/work'),[resolve('/runtime')]);
test('per-execution scratch is the only extra writable directory and cannot be widened by merged settings',()=>{
 const scratch=resolve('/private-attempt/claude-scratch'),settings=claudeDevelopmentSettings(resolve('/work'),[],scratch);
 assert.deepEqual(settings.sandbox.filesystem.allowWrite,[scratch]);assert.ok(settings.sandbox.filesystem.allowRead.includes(scratch));
 assert.equal(settings.sandbox.filesystem.allowRead.includes(resolve('/private-attempt')),false);
 assert.equal(inspectClaudeDevelopmentSettings({effective:settings},settings).passed,true);
 const widened=structuredClone(settings);widened.sandbox.filesystem.allowWrite.push(resolve('/tmp'));
 assert.equal(inspectClaudeDevelopmentSettings({effective:widened},settings).passed,false);
 assert.throws(()=>claudeDevelopmentSettings(resolve('/work'),[],'relative'),/invalid_claude_settings_paths/);
});
test('Claude candidate settings pin the workspace, runtime reads, metadata and no command/network escape',()=>{
 assert.equal(inspectClaudeDevelopmentSettings({effective:expected},expected).passed,true);
 assert.equal(expected.sandbox.filesystem.denyWrite.length,4);
 assert.throws(()=>claudeDevelopmentSettings('relative'),/invalid_claude_settings_paths/);
 assert.throws(()=>claudeDevelopmentSettings(resolve('/work'),['relative']),/invalid_claude_settings_paths/);
});
const changes=[
 ['sandbox','enabled',false],['sandbox','failIfUnavailable',false],['sandbox','excludedCommands',['PRIVATE']],['sandbox','allowUnsandboxedCommands',true],['sandbox','autoAllowBashIfSandboxed',true],['sandbox','enableWeakerNestedSandbox',true],['sandbox','enableWeakerNetworkIsolation',true],
 ['sandbox.filesystem','disabled',true],['sandbox.filesystem','allowWrite',['/PRIVATE']],['sandbox.filesystem','denyWrite',[]],['sandbox.filesystem','denyRead',[]],['sandbox.filesystem','allowRead',['/PRIVATE']],
 ['sandbox.network','allowedDomains',['PRIVATE']],['sandbox.network','deniedDomains',[]],['sandbox.network','allowUnixSockets',['/PRIVATE']],['sandbox.network','allowAllUnixSockets',true],['sandbox.network','allowLocalBinding',true],['sandbox.network','httpProxyPort',443],['sandbox.network','socksProxyPort',1080],
 ['permissions','allow',['Bash']],['permissions','ask',['Write']],['permissions','additionalDirectories',['/PRIVATE']],['permissions','blockReadsOutsideWorkingDirectories',false],
];
for(const [path,key,value] of changes)test(`effective ${path}.${key} widening fails without returning its value`,()=>{
 const effective=structuredClone(expected);let target=effective;for(const part of path.split('.'))target=target[part];target[key]=value;
 const result=inspectClaudeDevelopmentSettings({effective,sources:{PRIVATE:'secret'}},expected);assert.equal(result.passed,false);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|secret/);
});
test('missing response, errors and disabled hooks cannot be mistaken for applied settings',()=>{
 for(const response of [null,{},[],{effective:null},{effective:expected,errors:[{message:'PRIVATE'}]},{effective:{...expected,disableAllHooks:false}}])assert.equal(inspectClaudeDevelopmentSettings(response,expected).passed,false);
});
test('only initialize and get_settings are sent; raw initialization and config responses stay private',async()=>{
 const sent=[],transport={send:value=>sent.push(value),messages:(async function*(){yield {type:'control_response',response:{subtype:'success',request_id:'fleet-settings-initialize',response:{account:'PRIVATE'}}};yield {type:'control_response',response:{subtype:'success',request_id:'fleet-settings-read',response:{effective:expected,sources:{PRIVATE:'secret'}}}};})()};
 assert.equal((await readClaudeDevelopmentSettings(transport,expected,1000)).passed,true);
 assert.deepEqual(sent.map(m=>m.request.subtype),['initialize','get_settings']);assert.ok(sent.every(m=>m.type==='control_request'));
});
test('development startup waits for its private permission MCP connection before returning the transport',async()=>{
 const sent=[],transport={send:value=>sent.push(value),messages:(async function*(){
  yield {type:'control_response',response:{subtype:'success',request_id:'fleet-settings-initialize',response:{}}};
  yield {type:'control_response',response:{subtype:'success',request_id:'fleet-settings-read',response:{effective:expected}}};
  yield {type:'control_response',response:{subtype:'success',request_id:'fleet-settings-mcp-1',response:{mcpServers:[{name:'fleet_permission',status:'pending'}]}}};
  yield {type:'control_response',response:{subtype:'success',request_id:'fleet-settings-mcp-2',response:{mcpServers:[{name:'fleet_permission',status:'connected'}]}}};
  yield {type:'system',subtype:'init'};
 })()};
 const result=await readClaudeDevelopmentSettings(transport,expected,2000,'fleet_permission');assert.equal(result.checks.permissionChannel,true);
 assert.equal((await transport.messages.next()).value.subtype,'init');assert.equal(sent.some(m=>m.type==='user'),false);
});

test('Linux root denies canonicalize usr-merge aliases, deduplicate and keep every non-kernel root covered',()=>{
 const entries=()=>['bin','lib','lib64','sbin','usr','home','etc','tmp','proc','sys','dev'];
 const canonical=p=>({'/bin':'/usr/bin','/lib':'/usr/lib','/lib64':'/usr/lib64','/sbin':'/usr/sbin'}[p]??p);
 assert.deepEqual(claudeReadDenyPaths('linux',entries,canonical),['/etc','/home','/tmp','/usr']);
 assert.deepEqual(claudeReadDenyPaths('darwin',()=>{throw Error();}),['/']);
 assert.notDeepEqual(claudeReadDenyPaths('linux',()=>[...entries(),'new-mount'],canonical),claudeReadDenyPaths('linux',entries,canonical));
 for(const [names,resolve] of [[[],canonical],[['alias'],()=>'/'],[['unreadable'],()=>{throw Error();}],[['../escape'],canonical]])assert.throws(()=>claudeReadDenyPaths('linux',()=>names,resolve),/root_boundary_unavailable/);
});
