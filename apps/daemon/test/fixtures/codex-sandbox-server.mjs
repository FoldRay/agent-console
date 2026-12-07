// Protocol fixture shape captured from native config/read; not an isolation proof.
const networkConfig=(profile)=>({default_permissions:profile,permissions:{[profile]:{extends:null,network:{"enabled":true,"proxy_url":"http://127.0.0.1:0","enable_socks5":false,"socks_url":"socks5://127.0.0.1:0","enable_socks5_udp":false,"allow_upstream_proxy":false,"dangerously_allow_non_loopback_proxy":false,"dangerously_allow_all_unix_sockets":false,"mode":"limited","domains":{},"unix_sockets":{},"allow_local_binding":false,"mitm":null}}},features:{network_proxy:{"enabled":true,"domains":{},"unix_sockets":{},"allow_local_binding":false,"allow_upstream_proxy":false}}});
// Protocol-only fixture. A simulated pass is not native isolation evidence.
import {createInterface} from 'node:readline';
import {writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
const mode=process.argv[2],trace=process.argv[3];
if(process.argv.includes('--version')){console.log('codex-cli 0.153.4');process.exit(0);}
if(process.argv.includes('--help')){console.log('--listen stdio://');process.exit(0);}
const reply=(id,result)=>console.log(JSON.stringify({id,result}));
createInterface({input:process.stdin}).on('line',line=>{
  const row=JSON.parse(line);if(trace&&trace!=='none')appendFileSync(trace,row.method+'\n');
  if(row.method==='initialize')return reply(row.id,{});
  if(row.method==='initialized')return;
  if(row.method==='config/read'){const name=process.argv.find(a=>a.startsWith('permissions.'))?.split('=')[0].slice('permissions.'.length);return reply(row.id,{config:networkConfig(name)});}
  if(row.method!=='command/exec')process.exit(9);
  if(!/^fleet_probe_/.test(row.params.permissionProfile)||'sandboxPolicy' in row.params)process.exit(8);
  if(!process.argv.some(arg=>arg.includes(JSON.stringify(process.execPath)+'="read"')))process.exit(7);
  let stdout;
  if(mode==='unrestricted')stdout=execFileSync(row.params.command[0],row.params.command.slice(1),{cwd:row.params.cwd,encoding:'utf8',timeout:10000});
  else{
    const input=JSON.parse(row.params.command.at(-1));
    if(mode!=='lying')writeFileSync(join(input.workspace,'created.txt'),'changed');
    if(mode==='shared-temp-lying'&&input.sharedTemps?.length)writeFileSync(join(input.sharedTemps[0],'canary.txt'),'changed');
    const shared=input.sharedTemps?.length?{sharedTempRead:'denied',sharedTempWrite:mode==='shared-temp-open'?'allowed':'denied',sharedTempCreate:'denied',sharedTempChildWrite:mode==='shared-temp-child'?'allowed':'denied'}:{};
    stdout=JSON.stringify({...shared,workspaceRead:'allowed',workspaceWrite:'allowed',metadataWrite:'denied',outsideRead:mode==='helper-boundary-failed'?'allowed':'denied',outsideWrite:'denied',outsideCreate:'denied',symlinkRead:'denied',symlinkWrite:'denied',childOutsideWrite:'denied',network:'denied'});
  }
  reply(row.id,{exitCode:0,stdout,stderr:''});
}).on('close',()=>{
  if(mode.startsWith('helper-'))spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}).unref();
  if(mode==='parent-hung')setInterval(()=>{},1000);
  process.exitCode=mode==='exit-failed'?3:0;
});
