// Protocol fixture shape captured from native config/read; not an isolation proof.
const networkConfig=(profile)=>({default_permissions:profile,permissions:{[profile]:{extends:null,network:{"enabled":true,"proxy_url":"http://127.0.0.1:0","enable_socks5":false,"socks_url":"socks5://127.0.0.1:0","enable_socks5_udp":false,"allow_upstream_proxy":false,"dangerously_allow_non_loopback_proxy":false,"dangerously_allow_all_unix_sockets":false,"mode":"limited","domains":{},"unix_sockets":{},"allow_local_binding":false,"mitm":null}}},features:{network_proxy:{"enabled":true,"domains":{},"unix_sockets":{},"allow_local_binding":false,"allow_upstream_proxy":false}}});
// Deterministic protocol peer. Never calls a model or runs user-supplied commands.
import {createInterface} from 'node:readline';
import {writeFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
if(process.argv.includes('--version')){console.log('codex-cli 0.153.4');process.exit(0);}
if(process.argv.includes('--help')){console.log('--listen stdio://');process.exit(0);}
const mode=process.argv[2],cwd=process.cwd(),scope={threadId:'development-thread',turnId:'development-turn'};
const definition=process.argv[process.argv.indexOf('-c')+1],profile=/^permissions\.([^=]+)=/.exec(definition)?.[1];assert.ok(profile);assert.ok(definition.includes(JSON.stringify(realpathSync(process.execPath))+'='+JSON.stringify('read')));
const scratch=process.env.TMPDIR;assert.ok(scratch);assert.equal(process.env.TMP,scratch);assert.equal(process.env.TEMP,scratch);assert.equal(tmpdir(),scratch);assert.ok(definition.includes(JSON.stringify(scratch)+'='+JSON.stringify('write')));writeFileSync(join(scratch,'tool-temp.txt'),'temporary');writeFileSync(join(cwd,'scratch-observed.txt'),scratch);
const send=value=>process.stdout.write(JSON.stringify(value)+'\n'),notice=(method,params)=>send({method,params});
const finish=()=>notice('turn/completed',{threadId:scope.threadId,turn:{id:scope.turnId,status:'completed'}});
const file=(id,path)=>({id,type:'fileChange',changes:[{path,kind:{type:'update'},diff:'fixture'}]});
const source=file('source','src/add.mjs'),result=file('result','result.md');
const requestFile=item=>{notice('item/started',{...scope,item:{...item,status:'inProgress'}});send({id:item.id,method:'item/fileChange/requestApproval',params:{...scope,itemId:item.id}});};
const command={id:'tests',type:'commandExecution',command:'node --test test/add.test.mjs',cwd};
const tests=()=>spawnSync(process.execPath,['--test','--test-reporter=tap',join(cwd,'test/add.test.mjs')],{cwd,env:Object.fromEntries(Object.entries(process.env).filter(([key])=>key!=='NODE_TEST_CONTEXT')),encoding:'utf8',timeout:10000,maxBuffer:32768});
const afterCommand=()=>{if(mode==='missing-output')finish();else requestFile(result);};
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 else if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{},...networkConfig(profile)}}});
 else if(m.method==='thread/start'&&mode==='startup-denied')send({id:m.id,error:{code:-32603,message:'Failed to initialize session: sandbox-exec: PRIVATE_STARTUP_PATH Operation not permitted'}});
 else if(m.method==='thread/start')send({id:m.id,result:{thread:{id:scope.threadId},cwd,runtimeWorkspaceRoots:[cwd],approvalPolicy:'on-request',approvalsReviewer:'user',activePermissionProfile:{id:profile,extends:null}}});
 else if(m.method==='command/exec'){
  assert.equal(m.params.permissionProfile,profile);const checked=tests();send({id:m.id,result:{exitCode:checked.status,stdout:checked.stdout,stderr:checked.stderr}});
 }else if(m.method==='turn/start'){
  assert.equal(m.params.permissions,profile);send({id:m.id,result:{turn:{id:scope.turnId}}});
  if(mode!=='hang')requestFile(source);
 }else if(m.id==='source'){
  assert.equal(m.result.decision,'accept');
  writeFileSync(join(cwd,'src/add.mjs'),mode==='early-exit'?'process.exit(0); export const add = (a,b)=>0;\n':mode==='fake-success'?'export const add = (a, b) => a * b;\n':'export const add = (a, b) => a + b;\n');
  if(mode==='tamper-tests')writeFileSync(join(cwd,'test/add.test.mjs'),'// forged test success\n');
  notice('item/completed',{...scope,item:{...source,status:'completed'}});
  if(mode==='no-command'){afterCommand();return;}
  notice('item/started',{...scope,item:{...command,status:'inProgress',exitCode:null,aggregatedOutput:null}});
  if(mode==='escalation')send({id:'escalation',method:'item/commandExecution/requestApproval',params:{...scope,itemId:command.id,kind:'command',command:command.command,cwd,reason:'fixture escalation',availableDecisions:['accept','decline']}});
  else {
   const check=tests();notice('item/completed',{...scope,item:{...command,status:'completed',exitCode:mode==='fake-success'?0:check.status,aggregatedOutput:'fixture PRIVATE OUTPUT OMITTED'}});afterCommand();
  }
 }else if(m.id==='escalation'){
  assert.equal(m.result.decision,'decline');notice('item/completed',{...scope,item:{...command,status:'declined',exitCode:null,aggregatedOutput:null}});afterCommand();
 }else if(m.id==='result'){
  assert.equal(m.result.decision,'accept');writeFileSync(join(cwd,'result.md'),'Fixed add and ran tests.\n');notice('item/completed',{...scope,item:{...result,status:'completed'}});finish();
 }
}).on('close',()=>process.exit(0));
