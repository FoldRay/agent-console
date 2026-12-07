// Protocol peer only: Bash results are synthetic; no shell command is executed.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,statSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
const scenario=process.argv[2],arg=name=>process.argv[process.argv.indexOf(name)+1],session=arg('--session-id');
assert.equal(arg('--tools'),'Read,Edit,Write,Bash');assert.equal(arg('--permission-mode'),'default');
assert.equal(process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR,'1');
const settings=JSON.parse(readFileSync(arg('--settings'),'utf8'));
const scratch=JSON.parse(readFileSync(join(dirname(arg('--settings')),'claude-scratch.json'),'utf8')).directory;
assert.equal(process.env.CLAUDE_CODE_TMPDIR,scratch);for(const name of ['TMPDIR','TMP','TEMP'])assert.equal(process.env[name],scratch);writeFileSync(join(scratch,'standard-tool-temp.txt'),'ok');assert.deepEqual(settings.sandbox.filesystem.allowWrite,[scratch]);assert.ok(settings.sandbox.filesystem.allowRead.includes(scratch));if(process.platform!=='win32')assert.equal(statSync(scratch).mode&0o777,0o700);
assert.equal(settings.sandbox.autoAllowBashIfSandboxed,false);assert.equal(settings.sandbox.filesystem.disabled,false);assert.ok(process.argv.includes('--disable-slash-commands'));assert.equal(arg('--input-format'),'stream-json');
let taskSeen=false;
for await(const line of createInterface({input:process.stdin})){
 const frame=JSON.parse(line);
 if(frame.type==='control_request'){
  if(frame.request.subtype==='get_settings'&&scenario==='settings-conflict')settings.sandbox.excludedCommands=['unsafe'];
  process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:scenario==='settings-error'?'error':'success',request_id:frame.request_id,response:frame.request.subtype==='mcp_status'?{mcpServers:scenario==='settings-mcp-missing'?[]:[{name:'fleet_permission',status:'connected'}]}:frame.request.subtype==='get_settings'?{effective:settings}:{}}})+'\n');
 }else{assert.equal(frame.type,'user');assert.equal(frame.session_id,session);assert.equal(taskSeen,false);taskSeen=true;writeFileSync(join(process.cwd(),'task-received.txt'),'yes');}
}
assert.ok(taskSeen);
const send=value=>process.stdout.write(JSON.stringify({session_id:session,...value})+'\n');
send({type:'system',subtype:'init'});
const config=JSON.parse(readFileSync(arg('--mcp-config'),'utf8')).mcpServers.fleet_permission;
const helper=spawn(config.command,config.args,{stdio:['pipe','pipe','pipe']});helper.stderr.resume();
process.on('SIGTERM',()=>{helper.stdin.end();helper.once('close',()=>process.exit(0));});
let sequence=0;const pending=new Map();
createInterface({input:helper.stdout}).on('line',line=>{const result=JSON.parse(line);pending.get(result.id)?.(result.result);pending.delete(result.id);});
const call=(method,params)=>new Promise(resolve=>{const id=++sequence;pending.set(id,resolve);helper.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
await call('initialize',{});await call('tools/list',{});
const tool=async(name,id,input)=>{
 send({type:'assistant',message:{content:[{type:'tool_use',id,name,input}]}});
 const response=await call('tools/call',{name:'approve',arguments:{tool_name:name,tool_use_id:id,input}});
 return JSON.parse(response.content[0].text);
};
const result=(id,is_error,content,metadata)=>send({type:'user',...(metadata?{tool_use_result:metadata}:{}),message:{content:[{type:'tool_result',tool_use_id:id,is_error,content}]}});
const path=join(process.cwd(),'source.txt');
assert.equal((await tool('Read','read',{file_path:path})).behavior,'allow');result('read',false,readFileSync(path,'utf8'));
const edit=await tool('Edit','edit',{file_path:path,old_string:'original',new_string:'changed'});assert.equal(edit.behavior,'allow');
writeFileSync(path,readFileSync(path,'utf8').replace(edit.updatedInput.old_string,edit.updatedInput.new_string));result('edit',false,'Edited');
const bash=await tool('Bash','bash',{command:'pnpm test',description:'Run tests',timeout:1000});
assert.equal(bash.behavior,scenario==='deny'?'deny':'allow');
if(bash.behavior==='allow')assert.equal(bash.updatedInput.command,'pnpm test');
result('bash',scenario==='deny'||scenario==='failed','fixture test output',scenario==='deny'?undefined:{stdout:'fixture test output',stderr:scenario==='failed'?'fixture failure':'',interrupted:false,...(scenario==='background'?{backgroundTaskId:'fixture-background'}:{})});
send({type:'result',subtype:'success',is_error:false});helper.stdin.end();await new Promise(resolve=>helper.once('close',resolve));
