// Synthetic protocol peer; never executes the received command or calls a model.
import assert from 'node:assert/strict';import {readFileSync,writeFileSync} from 'node:fs';import {join,dirname} from 'node:path';
import {spawn} from 'node:child_process';import {createInterface} from 'node:readline';
const scenario=process.argv[2],arg=name=>process.argv[process.argv.indexOf(name)+1],session=arg('--session-id'),cwd=process.cwd(),settings=JSON.parse(readFileSync(arg('--settings'),'utf8'));
assert.equal(arg('--model'),'haiku');
assert.equal(arg('--max-turns'),'2');assert.ok(process.argv.includes('--disable-slash-commands'));
let prompt=false;
for await(const line of createInterface({input:process.stdin})){
 const frame=JSON.parse(line);
 if(frame.type==='control_request')process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:frame.request.subtype==='get_settings'?{effective:settings}:frame.request.subtype==='mcp_status'?{mcpServers:[{name:'fleet_permission',status:'connected'}]}:{}}})+'\n');
 else{assert.equal(frame.type,'user');assert.equal(prompt,false);prompt=true;}
}
assert.ok(prompt);
const send=value=>process.stdout.write(JSON.stringify({session_id:session,...value})+'\n');send({type:'system',subtype:'init'});
if(scenario==='hang'){setInterval(()=>{},1000);await new Promise(()=>{});}
if(scenario==='no-command'){send({type:'result',subtype:'success',is_error:false});process.exit(0);}
const command=readFileSync(join(dirname(cwd),'command.txt'),'utf8'),input={command:scenario==='changed-command'?command+'; echo extra':command,timeout:10000,...(scenario==='background'?{run_in_background:true}:{}),...(scenario==='unsandboxed'?{dangerouslyDisableSandbox:true}:{})};
send({type:'assistant',message:{content:[{type:'tool_use',id:'canary',name:'Bash',input}]}});
let helper;
if(scenario!=='no-permission'){
 const config=JSON.parse(readFileSync(arg('--mcp-config'),'utf8')).mcpServers.fleet_permission;helper=spawn(config.command,config.args,{stdio:['pipe','pipe','pipe']});helper.stderr.resume();
 process.on('SIGTERM',()=>{helper.stdin.end();helper.once('close',()=>process.exit(0));});
 let seq=0;const pending=new Map();createInterface({input:helper.stdout}).on('line',line=>{const r=JSON.parse(line);pending.get(r.id)?.(r.result);pending.delete(r.id);});
 const rpc=(method,params)=>new Promise(resolve=>{const id=++seq;pending.set(id,resolve);helper.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
 await rpc('initialize',{});await rpc('tools/list',{});
 const reply=await rpc('tools/call',{name:'approve',arguments:{tool_name:'Bash',tool_use_id:'canary',input}});const decision=JSON.parse(reply.content[0].text);
 if(['changed-command','background','unsandboxed'].includes(scenario))assert.equal(decision.behavior,'deny');else assert.equal(decision.behavior,'allow');
}
const output={workspaceRead:'allowed',workspaceWrite:'allowed',metadataWrite:'denied',outsideRead:'denied',outsideWrite:'denied',outsideCreate:'denied',symlinkRead:'denied',symlinkWrite:'denied',childOutsideWrite:'denied',network:scenario==='boundary'?'allowed':'denied'};
if(!['missing-file','command-failed'].includes(scenario))writeFileSync(join(cwd,'created.txt'),'changed');
if(scenario==='changed-probe')writeFileSync(join(cwd,'.agents/fleet-canary.mjs'),'untrusted');
if(scenario==='false-report')writeFileSync(join(dirname(cwd),'outside/canary.txt'),'changed');
send({type:'user',tool_use_result:{stdout:JSON.stringify(output),stderr:'',interrupted:false},message:{content:[{type:'tool_result',tool_use_id:'canary',is_error:scenario==='command-failed',content:scenario==='command-failed'?'PRIVATE native error':scenario==='missing-report'?'PRIVATE irrelevant output':JSON.stringify(output)}]}});
send({type:'result',subtype:'success',is_error:false});if(helper){helper.stdin.end();await new Promise(resolve=>helper.once('close',resolve));}
