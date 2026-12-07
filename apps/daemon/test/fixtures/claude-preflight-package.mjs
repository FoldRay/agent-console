// Compiled distribution check. The peer simulates native tools and never runs a model or shell task.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {mkdirSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
const [factoryPath,peerPath,directory]=process.argv.slice(2);
const {createLocalExecution}=await import(pathToFileURL(factoryPath).href);
for(const mode of ['settings-conflict','settings-error','settings-mcp-missing','completed']){
 const cwd=join(directory,mode);mkdirSync(cwd);const events=[];let execution,pending=Promise.resolve();
 const source=join(cwd,'source.txt');
 if(mode==='completed')writeFileSync(source,'original');
 const options={
  toolProfile:'workspace_development_v1',scope:{hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'},
  cwd,approvalWaitMs:3000,now:Date.now,newId:(()=>{let i=0;return()=>`approval-${++i}`;})(),
  allowPath:path=>path===source,allowReadPath:path=>path===source,allowCommand:(command,directory)=>command==='pnpm test'&&directory===cwd,
  emit(event){events.push(event);if(event.type==='approval.requested')pending=pending.then(()=>execution.bridge.respond({protocolVersion:1,scope:event.request.scope,responseId:event.request.scope.interactionId+'-answer',expectedRevision:1,decision:'allow'}));}
 };
 try{
  const start=()=>createLocalExecution('claude',{file:process.execPath,args:[peerPath,mode]},cwd,5000,options);
  if(mode!=='completed'){
   const error={ 'settings-conflict':/claude_settings_policy_conflict/,'settings-error':/claude_settings_request_failed/,'settings-mcp-missing':/claude_settings_permission_channel_unavailable/ }[mode];
   await assert.rejects(start,error);assert.deepEqual(events,[]);assert.deepEqual(readdirSync(cwd),[]);
  }else{
   execution=await start();await execution.bridge.start('Protocol fixture');await execution.bridge.done;await pending;
   assert.equal((await execution.native.wait(2000)).code,0);
   assert.equal(readFileSync(source,'utf8'),'changed');
   assert.equal(events.filter(e=>e.type==='session.bound').length,1);
   assert.deepEqual(events.filter(e=>e.type==='approval.requested').map(e=>e.request.interactionKind),['file_write','command_execution']);
   assert.equal(events.filter(e=>e.type==='tool.finished'&&e.status==='completed').length,3);
   assert.equal(events.find(e=>e.type==='execution.ended').status,'completed');
  }
 }finally{if(execution){await execution.native.terminate();execution.dispose();}}
}
console.log('compiled-claude-preflight-passed');
