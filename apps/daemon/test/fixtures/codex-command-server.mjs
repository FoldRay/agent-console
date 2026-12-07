// Protocol fixture shape captured from native config/read; not an isolation proof.
const networkConfig=(profile)=>({default_permissions:profile,permissions:{[profile]:{extends:null,network:{"enabled":true,"proxy_url":"http://127.0.0.1:0","enable_socks5":false,"socks_url":"socks5://127.0.0.1:0","enable_socks5_udp":false,"allow_upstream_proxy":false,"dangerously_allow_non_loopback_proxy":false,"dangerously_allow_all_unix_sockets":false,"mode":"limited","domains":{},"unix_sockets":{},"allow_local_binding":false,"mitm":null}}},features:{network_proxy:{"enabled":true,"domains":{},"unix_sockets":{},"allow_local_binding":false,"allow_upstream_proxy":false}}});
// Deterministic protocol peer. It never executes the advertised command.
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
const mode=process.argv[2],scope={threadId:'command-thread',turnId:'command-turn'};
const item={type:'commandExecution',id:'command-item',command:'pnpm test',cwd:process.cwd()};
const definition=process.argv[process.argv.indexOf('-c')+1];
const profile=/^permissions\.(fleet_[a-z0-9_]+)=/.exec(definition)?.[1];
assert.ok(profile);assert.ok(definition.includes('":root"="deny"'));if(process.platform==='linux'){
 assert.ok(definition.includes('network={enabled=true,proxy_url="http://127.0.0.1:0"'));
 assert.ok(definition.includes('domains={},unix_sockets={},allow_local_binding=false'));
 assert.ok(process.argv.includes('features.network_proxy={enabled=true,domains={},unix_sockets={},allow_local_binding=false,allow_upstream_proxy=false}'));
}else assert.ok(definition.includes('network={enabled=false}'));
assert.ok(definition.includes(JSON.stringify(process.cwd())+'="write"'));
const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
const notice=(method,params)=>send({method,params});
let responses=0;
createInterface({input:process.stdin}).on('line',line=>{
 const message=JSON.parse(line);
 if(message.method==='initialize'){assert.equal(message.params.capabilities.experimentalApi,true);send({id:message.id,result:{}});}
 else if(message.method==='config/read')send({id:message.id,result:{config:{mcp_servers:{},...networkConfig(profile)}}});
 else if(['thread/start','thread/resume'].includes(message.method)){
  assert.equal(message.params.permissions,profile);assert.equal(message.params.sandbox,undefined);assert.deepEqual(message.params.runtimeWorkspaceRoots,[process.cwd()]);assert.equal(message.params.approvalPolicy,'on-request');
  assert.equal(message.params.config['features.shell_tool'],true);
  const result={thread:{id:scope.threadId},cwd:process.cwd(),runtimeWorkspaceRoots:[process.cwd()],approvalPolicy:'on-request',approvalsReviewer:'user',activePermissionProfile:{id:profile,extends:null}};
  if(mode==='mismatch')result.activePermissionProfile.id='fleet_other';
  if(mode==='resume')assert.equal(message.params.threadId,scope.threadId);
  send({id:message.id,result});
 }else if(message.method==='turn/start'){
  assert.notEqual(mode,'mismatch');assert.equal(message.params.permissions,profile);assert.equal(message.params.sandboxPolicy,undefined);assert.equal(message.params.approvalsReviewer,'user');
  send({id:message.id,result:{turn:{id:scope.turnId}}});
  notice('item/started',{...scope,item:{...item,status:'inProgress',exitCode:null,aggregatedOutput:null}});
  send({id:'command-approval',method:'item/commandExecution/requestApproval',params:{...scope,itemId:item.id,kind:'command',command:item.command,cwd:item.cwd,reason:'Run tests',availableDecisions:['accept','decline']}});
 }else if(message.id==='command-approval'){
  assert.equal(++responses,1);assert.equal(message.error,undefined);assert.ok(['accept','decline'].includes(message.result.decision));
  const allowed=message.result.decision==='accept';
  notice('serverRequest/resolved',{threadId:scope.threadId,requestId:'command-approval'});
  notice('item/completed',{...scope,item:{...item,status:allowed?(mode==='failed'?'failed':'completed'):'declined',exitCode:allowed?(mode==='failed'?1:0):null,aggregatedOutput:allowed?'fixture test output':null}});
  notice('turn/completed',{threadId:scope.threadId,turn:{id:scope.turnId,status:allowed?'completed':'interrupted'}});
 }
}).on('close',()=>process.exit(0));
