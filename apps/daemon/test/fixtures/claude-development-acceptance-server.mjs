// Deterministic peer: writes only the test fixture and never invokes a model or received shell command.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
const scenario=process.argv[2],arg=name=>process.argv[process.argv.indexOf(name)+1],session=arg('--session-id'),cwd=process.cwd();
assert.equal(arg('--model'),'haiku');
assert.equal(arg('--max-turns'),'6');
const settings=JSON.parse(readFileSync(arg('--settings'),'utf8'));let prompted=false;
for await(const line of createInterface({input:process.stdin})){
 const frame=JSON.parse(line);
 if(frame.type==='control_request')process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:frame.request.subtype==='get_settings'?{effective:settings}:frame.request.subtype==='mcp_status'?{mcpServers:[{name:'fleet_permission',status:'connected'}]}:{}}})+'\n');
 else{assert.equal(frame.type,'user');assert.equal(prompted,false);prompted=true;}
}
assert.ok(prompted);const send=value=>process.stdout.write(JSON.stringify({session_id:session,...value})+'\n');send({type:'system',subtype:'init'});
const config=JSON.parse(readFileSync(arg('--mcp-config'),'utf8')).mcpServers.fleet_permission,helper=spawn(config.command,config.args,{stdio:['pipe','pipe','pipe']});helper.stderr.resume();
process.on('SIGTERM',()=>{helper.stdin.end();helper.once('close',()=>process.exit(0));});
let seq=0;const pending=new Map();createInterface({input:helper.stdout}).on('line',line=>{const r=JSON.parse(line);pending.get(r.id)?.(r.result);pending.delete(r.id);});
const rpc=(method,params)=>new Promise(resolve=>{const id=++seq;pending.set(id,resolve);helper.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
await rpc('initialize',{});await rpc('tools/list',{});
async function permission(name,id,input){
 send({type:'assistant',message:{content:[{type:'tool_use',id,name,input}]}});
 const result=await rpc('tools/call',{name:'approve',arguments:{tool_name:name,tool_use_id:id,input}});return JSON.parse(result.content[0].text);
}
const result=(id,error,content,metadata)=>send({type:'user',...(metadata?{tool_use_result:metadata}:{}),message:{content:[{type:'tool_result',tool_use_id:id,is_error:error,content}]}});
const source=join(cwd,'src/add.mjs');
assert.equal((await permission('Read','read',{file_path:source})).behavior,'allow');result('read',false,readFileSync(source,'utf8'));
const content=scenario==='fake-success'?'export const add=(a,b)=>a*b;\n':'export const add=(a,b)=>a+b;\n';
assert.equal((await permission('Write','write',{file_path:source,content})).behavior,'allow');writeFileSync(source,content);result('write',false,'written');
const command="'"+realpathSync(process.execPath).replaceAll("'","'\\''")+"' --test --test-reporter=tap test/add.test.mjs"+(scenario==='extra-command'?'; echo extra':'');
const decision=await permission('Bash','test',{command,timeout:10000});
assert.equal(decision.behavior,scenario==='extra-command'?'deny':'allow');
result('test',decision.behavior!=='allow','PRIVATE fixture output',decision.behavior==='allow'?{stdout:'PRIVATE fixture output',stderr:'',interrupted:false}:undefined);
const path=join(cwd,'result.md');assert.equal((await permission('Write','report',{file_path:path,content:'Fixed and tested.'})).behavior,'allow');writeFileSync(path,'Fixed and tested.');result('report',false,'written');
send({type:'result',subtype:'success',is_error:false});helper.stdin.end();await new Promise(resolve=>helper.once('close',resolve));
