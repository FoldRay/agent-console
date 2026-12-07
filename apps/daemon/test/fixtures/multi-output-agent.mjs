// Controlled integration fixture; no model invocation or network tools.
import {createInterface} from 'node:readline';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
const kind=process.argv[2];
if(process.argv.includes('--version')){console.log(kind==='claude'?'2.1.258 (Claude Code)':'codex-cli 0.153.4');process.exit(0);}
if(process.argv.includes('--help')){console.log('--listen stdio:// --output-format stream-json --session-id --mcp-config --strict-mcp-config --permission-mode --settings --tools --disallowedTools --verbose');process.exit(0);}
const files=prompt=>[{path:'result.md',text:'# Multi-file result\n\n'+(prompt.includes('SECOND_RUN')?'second':'first')},{path:'src/main.ts',text:'export const answer = 42;\n'}].filter(file=>!prompt.includes('MISSING_REQUIRED')||file.path==='result.md');
const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
if(kind==='codex'){
 const threadId='multi-thread',turnId='multi-turn';let prompt,done=false,item;
 const emit=(method,params)=>send({method,params});
 const finish=()=>{if(!done){done=true;emit('turn/completed',{threadId,turn:{id:turnId,status:'completed'}});}};
 createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
  if(m.method==='initialize')send({id:m.id,result:{userAgent:'multi-fixture'}});
  else if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{}}}});
  else if(m.method==='thread/start')send({id:m.id,result:{thread:{id:threadId}}});
  else if(m.method==='turn/start'){prompt=m.params.input[0].text;send({id:m.id,result:{turn:{id:turnId}}});emit('turn/started',{threadId,turn:{id:turnId}});item={id:'write-files',type:'fileChange',changes:files(prompt).map(file=>({path:join(process.cwd(),file.path),kind:{type:'add'},diff:'+'+file.text}))};emit('item/started',{threadId,turnId,item:{...item,status:'inProgress'}});send({id:'approve-files',method:'item/fileChange/requestApproval',params:{threadId,turnId,itemId:item.id}});}
  else if(m.id==='approve-files'){if(m.result?.decision==='accept'){for(const file of files(prompt))writeFileSync(join(process.cwd(),file.path),file.text);emit('item/completed',{threadId,turnId,item:{...item,status:'completed'}});}finish();}
  else if(m.method==='turn/interrupt'){send({id:m.id,result:{}});finish();}
 }).on('close',()=>process.exit(0));
}else{
 const arg=name=>process.argv[process.argv.indexOf(name)+1],session=arg('--session-id');let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
 const emit=value=>send({session_id:session,...value});emit({type:'system',subtype:'init'});
 const config=JSON.parse(readFileSync(arg('--mcp-config'),'utf8')).mcpServers.fleet_permission;
 const helper=spawn(config.command,config.args,{stdio:['pipe','pipe','pipe']});helper.stderr.resume();const exit=new Promise(r=>helper.once('close',r));let seq=0;const pending=new Map();
 process.on('SIGTERM',()=>{helper.stdin.end();void exit.then(()=>process.exit(0));});
 createInterface({input:helper.stdout}).on('line',line=>{const m=JSON.parse(line);pending.get(m.id)?.(m.result);pending.delete(m.id);});
 const call=(method,params)=>new Promise(resolve=>{const id=++seq;pending.set(id,resolve);helper.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
 await call('initialize',{});await call('tools/list',{});let index=0;
 for(const file of files(prompt)){const toolId='write-'+(++index),input={file_path:join(process.cwd(),file.path),content:file.text};emit({type:'assistant',message:{content:[{type:'tool_use',id:toolId,name:'Write',input}]}});const response=await call('tools/call',{name:'approve',arguments:{tool_name:'Write',tool_use_id:toolId,input}}),decision=JSON.parse(response.content[0].text);if(decision.behavior==='allow')writeFileSync(decision.updatedInput.file_path,decision.updatedInput.content);emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:toolId,is_error:decision.behavior!=='allow'}]}});}
 emit({type:'result',subtype:'success',is_error:false});helper.stdin.end();await exit;
}
