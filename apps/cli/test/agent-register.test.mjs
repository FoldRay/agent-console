import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {resolveRegistration} from '../src/agent-register.ts';
import {CliFailure} from '../src/errors.ts';
import {suggestAgent} from '../src/setup-wizard.ts';

const flags={'data-dir':'unused', executable:process.execPath};
const work=[{workspaceId:'one',repository:'/a'}, {workspaceId:'two',repository:'/b'}];
function temporary(t){
  const path=mkdtempSync(join(tmpdir(),'fleet register '));
  t.after(()=>rmSync(path,{force:true,recursive:true}));
  return path;
}

test('interactive registration asks only for the missing Agent and ambiguous workspace',async()=>{
  const ui={
    choose:async()=> 'claude-code',
    many:async(message,choices)=>{assert.deepEqual(choices.map(c=>c.value),['one','two']);return ['two'];},
    input:assert.fail,
  };
  const result=await resolveRegistration(undefined,flags,async request=>{
    assert.equal(request.operation,'workspace.list');return work;
  },ui);
  assert.equal(result.registrationId,'claude');
  assert.deepEqual(result.workspaceIds,['two']);
  await assert.rejects(resolveRegistration('codex',flags,async()=>work),/registration_workspace_required/);
  await assert.rejects(resolveRegistration('codex',flags,async()=>[]),/registration_no_workspace/);
  const cancel=new Error('cancelled');
  await assert.rejects(resolveRegistration(undefined,flags,assert.fail,{choose:()=>{throw cancel;}}),e=>e===cancel);
});

test('explicit scope skips discovery and preserves custom entry arguments',async()=>{
  const result=await resolveRegistration('claude',{...flags,id:'custom',workspace:['two','one'],arg:['PRIVATE']},assert.fail);
  assert.deepEqual(result,{agentKind:'claude',registrationId:'custom',nativeCommand:{file:process.execPath,args:['PRIVATE']},workspaceIds:['one','two']});
  await assert.rejects(resolveRegistration('codex',{...flags,executable:'./relative'},assert.fail),/absolute_executable_required/);
});

test('legacy node resolves an enabled grant only after verifying the original repository',async t=>{
  const dir=temporary(t), file=join(dir,'setup-plan.json');
  const work={workspaceId:'work',repository:dir,kind:'git'};
  writeFileSync(file,JSON.stringify({version:1,platform:{origin:'https://fleet.example.com',allowLoopback:false,name:'node'},
    service:null,workspaces:[work],agents:[]}));
  let grant={workspaceId:'work',repository:dir,enabled:true};
  const read=async command=>{
    if(command.operation==='workspace.list')throw new CliFailure('unsupported_operation',4);
    assert.equal(command.operation,'workspace.get');assert.equal(command.payload.workspaceId,'work');
    return grant;
  };
  const resolve=()=>resolveRegistration('codex',{...flags,'data-dir':dir},read);
  assert.deepEqual((await resolve()).workspaceIds,['work']);
  grant.enabled=false;await assert.rejects(resolve(),/registration_workspace_required/);
  grant.enabled=true;grant.repository=join(dir,'elsewhere');
  await assert.rejects(resolve(),/registration_workspace_changed/);
  await assert.rejects(resolveRegistration('codex',{...flags,'data-dir':dir},async()=>{throw Error('lost_reply');}),/lost_reply/);
});

test('discovery retains a stable launcher instead of the current version target',{skip:process.platform==='win32'},t=>{
  const dir=temporary(t),launcher=join(dir,'claude');
  symlinkSync(process.execPath,launcher);
  assert.equal(suggestAgent('claude',{PATH:dir}),launcher);
});

test('terminal authorization uses only the single registered scope and current binding; never silently restores a changed grant',async()=>{
  const {authorizeTerminal}=await import('../src/terminal.ts');
  let prior;
  const calls=[];
  const request=async ({operation,payload})=>{
    calls.push(operation);
    if(operation==='agent.get')return {revision:2,workspaceIds:['work']};
    if(operation==='terminal.list')return {grants:prior?[prior]:[]};
    if(operation==='platform.status')return {state:'paired',origin:'https://fleet.example.org',device:{id:'dev',teamId:'team',ownerSubject:'me'}};
    assert.equal(operation,'terminal.authorize');
    return payload;
  };
  const result=await authorizeTerminal('codex',request,{interactive:false});
  assert.deepEqual(result,{registrationId:'codex',agentRevision:2,expectedRevision:0,workspaceIds:['work'],
    expectedTarget:{origin:'https://fleet.example.org',deviceId:'dev',teamId:'team',ownerSubject:'me'}});
  prior={registrationId:'codex',revision:3,enabled:false};
  await assert.rejects(authorizeTerminal('codex',request,{interactive:false}),/terminal_revision_required/);
  assert.equal(calls.filter(c=>c==='terminal.authorize').length,1);
});
