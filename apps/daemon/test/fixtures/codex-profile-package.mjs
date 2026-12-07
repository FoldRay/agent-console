// Exercises the compiled factory under the distribution's Node, with a protocol-only peer.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const [factoryPath, peerPath, directory] = process.argv.slice(2);
const { createLocalExecution } = await import(pathToFileURL(factoryPath).href);
for (const mode of ['completed', 'resume', 'mismatch']) {
 const cwd=join(directory,mode);mkdirSync(cwd);const events=[];let execution,pending=Promise.resolve();
 try {
  execution=await createLocalExecution('codex',{file:process.execPath,args:[peerPath,mode]},cwd,5000,{
   toolProfile:'workspace_development_v1',...(mode==='resume'?{resume:{priorAttemptId:'prior',nativeSessionId:'command-thread'}}:{}),
   scope:{hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'},cwd,approvalWaitMs:3000,now:Date.now,newId:()=> 'approval',allowPath:()=>false,allowCommand:()=>true,
   emit(event){events.push(event);if(event.type==='approval.requested')pending=execution.bridge.respond({protocolVersion:1,scope:event.request.scope,responseId:'answer',expectedRevision:1,decision:'allow'});}
  });
  if(mode==='mismatch'){
   await assert.rejects(execution.bridge.start('Protocol fixture'),/native_permission_profile_mismatch/);await assert.rejects(execution.bridge.done);assert.deepEqual(events,[]);
  }else{
   await execution.bridge.start('Protocol fixture');await execution.bridge.done;await pending;
   assert.equal(events.filter(e=>e.type==='session.bound').length,1);assert.equal(events.filter(e=>e.type==='tool.finished').length,1);
   assert.equal(events.find(e=>e.type==='execution.ended').status,'completed');
  }
  execution.native.endInput();assert.equal((await execution.native.wait(2000)).code,0);
 }finally{if(execution){await execution.native.terminate();execution.dispose();}}
}
console.log('compiled-profile-binding-passed');
