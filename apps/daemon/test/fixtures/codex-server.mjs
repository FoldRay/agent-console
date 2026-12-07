import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
let output='fixture\n';
const mode = process.argv[2]; const tid = 'thread-fixture'; const turn = 'turn-fixture';
if(mode==='state-unavailable'){
 process.stderr.write('Error: failed to initialize sqlite state runtime under /private/account-state: private fixture secret\n');
 process.exit(1);
}
const send = m => process.stdout.write(JSON.stringify(m)+'\n');
const notice = (method, params) => send({method,params});
const scoped = {threadId:tid,turnId:turn};
const item = {id:'file-1',type:'fileChange',changes:[{path:join(process.cwd(),'out.txt'),kind:{type:'add'},diff:'+fixture'}]};
const complete = status => notice('turn/completed',{threadId:tid,turn:{id:turn,status}});
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{userAgent:'fixture'}});
 else if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{}}}});
 else if(m.method==='thread/start')send({id:m.id,result:{thread:{id:tid}}});
 else if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:turn}}});notice('turn/started',{threadId:tid,turn:{id:turn}});
  if(mode==='read-skill'){send({id:99,method:'item/tool/call',params:{...scoped,callId:'read1',tool:'fleet_read_skill',namespace:null,arguments:{path:'skill-test/v1/SKILL.md'}}});return;}
  notice('item/started',{...scoped,item:{...item,status:'inProgress'}});
  send({id:0,method:mode==='unsupported'?'item/permissions/requestApproval':'item/fileChange/requestApproval',params:{...scoped,itemId:'file-1'}});
 } else if(m.id===99 && m.result){
  output=JSON.parse(m.result.contentItems[0].text).content;
  notice('item/started',{...scoped,item:{...item,status:'inProgress'}});
  send({id:0,method:'item/fileChange/requestApproval',params:{...scoped,itemId:'file-1'}});
 } else if(m.method==='turn/interrupt') {send({id:m.id,result:{}});complete('interrupted');}
 else if(m.id===0 && !m.method && m.result){
  notice('serverRequest/resolved',{threadId:tid,requestId:0});
  if(m.result.decision==='accept'){
   writeFileSync(join(process.cwd(),'out.txt'),output);
   setTimeout(()=>{notice('item/completed',{...scoped,item:{...item,status:'completed'}});complete('completed');},mode==='slow'?500:20);
  }else{notice('item/completed',{...scoped,item:{...item,status:'declined'}});complete('interrupted');}
 }
}).on('close',()=>{
 if(mode.startsWith('tail-')){
  const tail=mode==='tail-notice'?JSON.stringify({method:'fixture/tail',params:{private:'PRIVATE_TAIL_DATA'}})+'\n':
   mode==='tail-invalid-protocol'?JSON.stringify({id:999,result:{private:'PRIVATE_TAIL_DATA'}})+'\n':
   mode==='tail-truncated'?'{"private":"PRIVATE_TAIL_DATA"}':'PRIVATE_TAIL_DATA\n';
  process.stdout.write(tail,()=>process.exit(0));
 }else if(mode==='linger-success'){
  const worker=spawn(process.execPath,['-e',"process.send('ready');process.disconnect();setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc']});
  worker.once('message',()=>{writeFileSync(join(process.cwd(),'worker-pid.txt'),String(worker.pid));worker.unref();process.exit(0);});
 }else if(mode==='linger-killed')setInterval(()=>{},1000);
 else if(mode==='delay-stop')setTimeout(()=>process.exit(0),700);else process.exit(0);
});
