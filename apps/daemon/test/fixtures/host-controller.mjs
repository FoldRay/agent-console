import { readFileSync } from 'node:fs';
import { launchDetachedHost,reconnectHost } from '../../src/host-controller.ts';
const configPath=process.argv[2];const config=JSON.parse(readFileSync(configPath,'utf8'));const mode=process.argv[3];
const sleep=()=>new Promise(r=>setTimeout(r,20));
if(mode==='start')await launchDetachedHost(configPath);
let client;
for(let i=0;i<200;i++){try{client=await reconnectHost(config.stateDirectory,config.scope);break;}catch{await sleep();}}
if(!client)throw new Error('host_not_ready');
const snapshot=await client.request({operation:'inspect',payload:{}});
const lease=await client.request({operation:'acquire',payload:{expectedGeneration:snapshot.generation}});
let cursor=0;const seen=[];let approval;
for(let i=0;i<200&&!approval;i++){
 const page=await client.request({operation:'events',payload:{afterSeq:cursor,limit:2}});seen.push(...page.events);cursor=page.nextSeq;
 approval=seen.find(e=>e.type==='approval.requested');if(!approval)await sleep();
}
if(!approval)throw new Error('approval_missing');
const state=await client.request({operation:'approval',payload:{interactionId:approval.request.scope.interactionId}});
if(mode==='start'){
 process.stdout.write(JSON.stringify({pid:seen.find(e=>e.type==='host.started').pid,scope:config.scope,approval:approval.request,nativeSessionId:seen.find(e=>e.type==='session.bound').nativeSessionId,cursor,state:state.status})+'\n');
 setInterval(()=>{},1000);
}else{
 const response={protocolVersion:1,scope:approval.request.scope,responseId:'controller-answer',expectedRevision:1,decision:'allow'};
 await client.request({operation:'respond',payload:{generation:lease.generation,response}});
 process.stdout.write(JSON.stringify({generation:lease.generation,nativeSessionId:seen.find(e=>e.type==='session.bound').nativeSessionId,cursor,state:state.status})+'\n');client.close();
}
