// Deterministic native protocol fixture. Its private session file models Agent-owned persistence.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
const [kind,stateFile,mode]=process.argv.slice(2);
if(process.argv.includes('--version')){console.log(kind==='claude'?'2.1.258 (Claude Code)':'codex-cli 0.153.4');process.exit(0);}
if(process.argv.includes('--help')){console.log('--listen stdio:// --output-format stream-json --session-id --resume --mcp-config --strict-mcp-config --permission-mode --settings --tools --disallowedTools --verbose');process.exit(0);}
const automatic=['retry-auto','retry-manual'].includes(mode);
const phase=mode?.startsWith('retry')?(existsSync(stateFile)?'resume':'first'):mode,resumed=phase==='resume',failFirst=mode?.startsWith('retry')&&!resumed;
const prior=resumed?JSON.parse(readFileSync(stateFile,'utf8')):null;
const session=prior?.id??randomUUID(),path=join(process.cwd(),resumed?(automatic?'result.md':'second.txt'):'first.txt');
const record=()=>{if(prior){assert.equal(prior.cwd,process.cwd());assert.equal(readFileSync(join(process.cwd(),'first.txt'),'utf8'),'preserve first');}writeFileSync(stateFile,JSON.stringify({id:session,cwd:process.cwd(),resumed}));};
const send=m=>process.stdout.write(JSON.stringify(m)+'\n');
if(kind==='codex'){
 const turn=randomUUID(),scope={threadId:session,turnId:turn},item={id:'write',type:'fileChange',changes:[{path,kind:{type:'add'}}]};let output='preserve first';
 const notice=(method,params)=>send({method,params});
 const ask=()=>{notice('item/started',{...scope,item});send({id:0,method:'item/fileChange/requestApproval',params:{...scope,itemId:'write'}});};
 createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);
  if(m.method==='initialize')send({id:m.id,result:{}});
  else if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{}}}});
  else if(['thread/start','thread/resume','thread/fork'].includes(m.method)){
   assert.equal(m.method,resumed?'thread/resume':'thread/start');if(resumed)assert.equal(m.params.threadId,session);record();send({id:m.id,result:{thread:{id:session}}});
  }else if(m.method==='turn/start'){
   assert.equal(m.params.threadId,session);send({id:m.id,result:{turn:{id:turn}}});notice('turn/started',{threadId:session,turn:{id:turn}});
   if(resumed&&!automatic)send({id:50,method:'item/tool/call',params:{...scope,tool:'fleet_read_skill',namespace:null,callId:'read',arguments:{path:'skill-test/v1/SKILL.md'}}});else ask();
  }else if(m.id===50&&m.result){assert.equal(m.result.success,true);output=JSON.parse(m.result.contentItems[0].text).content;ask();}
  else if(m.id===0&&m.result){assert.equal(m.result.decision,'accept');writeFileSync(path,output);notice('item/completed',{...scope,item:{...item,status:'completed'}});notice('turn/completed',{threadId:session,turn:{id:turn,status:failFirst?'failed':'completed',...(failFirst?{error:{codexErrorInfo:mode==='retry-manual'?'other':'serverOverloaded',message:'fixture overload'}}:{})}});}
 }).on('close',()=>process.exit(0));
}else{
 const arg=name=>process.argv[process.argv.indexOf(name)+1];assert.equal(arg(resumed?'--resume':'--session-id'),resumed?session:arg('--session-id'));
 assert.ok(!process.argv.includes(resumed?'--session-id':'--resume'));const id=resumed?session:arg('--session-id');
 // The first process's UUID is supplied by Fleet, not selected by this fixture.
 if(resumed)record();else writeFileSync(stateFile,JSON.stringify({id,cwd:process.cwd(),resumed:false}));
 for await(const _ of process.stdin){}const emit=m=>send({session_id:id,...m});emit({type:'system',subtype:'init'});
 const cfg=JSON.parse(readFileSync(arg('--mcp-config'),'utf8')).mcpServers.fleet_permission;
 const helper=spawn(cfg.command,cfg.args,{stdio:['pipe','pipe','pipe']});helper.stderr.resume();const closed=new Promise(resolve=>helper.once('close',resolve));
 let seq=0;const pending=new Map();createInterface({input:helper.stdout}).on('line',line=>{const m=JSON.parse(line);pending.get(m.id)?.(m.result);pending.delete(m.id);});
 const call=(method,params)=>new Promise(resolve=>{const id=++seq;pending.set(id,resolve);helper.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
 await call('initialize',{});await call('tools/list',{});let output='preserve first';
 if(resumed&&!automatic){const r=await call('tools/call',{name:'read_skill',arguments:{path:'skill-test/v1/SKILL.md'}});assert.ok(!r.isError);output=JSON.parse(r.content[0].text).content;}
 const input={file_path:path,content:output};emit({type:'assistant',message:{content:[{type:'tool_use',id:'write',name:'Write',input}]}});
 const r=await call('tools/call',{name:'approve',arguments:{tool_name:'Write',tool_use_id:'write',input}});const decision=JSON.parse(r.content[0].text);assert.equal(decision.behavior,'allow');writeFileSync(decision.updatedInput.file_path,decision.updatedInput.content);
 emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'write',is_error:false}]}});if(failFirst)emit({type:'assistant',error:mode==='retry-manual'?'unknown':'server_error',message:{content:[]}});emit({type:'result',permission_denials:[],subtype:failFirst?'error_during_execution':'success',is_error:failFirst});helper.stdin.end();await closed;if(automatic&&failFirst)process.exitCode=1;
}
