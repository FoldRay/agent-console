import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {WebSocketServer} from 'ws';
import {ExecutionLink} from '../src/execution-link.ts';
import {parseExecutionClientFrame,EXECUTION_PROTOCOL} from '@agent-console/contracts';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){const end=Date.now()+10000;while(Date.now()<end){const v=fn();if(v)return v;await pause(20);}throw Error('link_fixture_timeout');}
const request={selection:{taskId:'task',registrationId:'agent',workspaceId:'work',grantRevision:1},call:{operation:'workspace.prepare',payload:{workspaceId:'work',taskId:'task',sourceRef:'HEAD'}}};
async function fixture(t){
 const server=createServer(),wss=new WebSocketServer({server});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 let beforeClose=()=>{};let enabled=false,bindings=false,withdrawals=false,ack=true,connections=0,executor=async()=>({task:'task'});
 const credential={origin:`http://127.0.0.1:${server.address().port}`,secret:'fixture',device:{id:'device',teamId:'team',ownerSubject:'owner',generation:1,expiresAt:new Date(Date.now()+60000).toISOString()}};
 const catalogs=[],replies=[],calls=[];let current;
 const publication={hasWithdrawals:()=>withdrawals,catalog:()=>enabled?[{registrationId:'agent',agentRevision:1,grantRevision:1,kind:'codex',version:'1.0',workspaceIds:['work']}]:[],store:{hasTasks:()=>bindings}};
 publication.snapshot=publication.catalog;
 const link=new ExecutionLink({credential:()=>credential},publication,{async call(target,input){calls.push({target,input});return executor();}},()=>({instanceId:'instance',phase:'running',active:0}));
 wss.on('connection',socket=>{connections++;current={socket,epoch:'epoch-'+connections};const epoch=current.epoch;
 socket.send(JSON.stringify({type:'welcome',epoch}));socket.on('message',raw=>{const frame=parseExecutionClientFrame(JSON.parse(raw.toString()));if(frame.type==='catalog'){catalogs.push(frame);if(ack)socket.send(JSON.stringify({type:'ack',epoch,seq:frame.seq}));}else replies.push(frame);});});
 t.after(async()=>{beforeClose();await link.close();for(const socket of wss.clients)socket.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>server.close(r));});
 return {link,credential,catalogs,replies,calls,set beforeClose(fn){beforeClose=fn;},get current(){return current;},get connections(){return connections;},set enabled(v){enabled=v;},set bindings(v){bindings=v;},set withdrawals(v){withdrawals=v;},set ack(v){ack=v;},set executor(v){executor=v;},send(id,override={}){current.socket.send(JSON.stringify({type:'call',epoch:current.epoch,id,request,...override}));}};
}
test('execution link is opt-in, requires catalog ACK, reconnects by credential generation and drains revoked bindings',async t=>{
 const f=await fixture(t);f.link.start();await pause(1100);assert.equal(f.connections,0);assert.equal(f.link.status().state,'disabled');
 f.enabled=true;f.ack=false;await until(()=>f.catalogs.length);assert.equal(f.current.socket.protocol,EXECUTION_PROTOCOL);assert.equal(f.link.status().state,'connecting');assert.equal(f.link.status().lastAckAt,null);
 f.send('before-ack');await until(()=>f.link.status().state==='reconnecting');assert.equal(f.calls.length,0);assert.equal(f.link.status().diagnostic,'protocol_rejected');
 f.ack=true;await until(()=>f.link.status().state==='online');f.send('accepted');await until(()=>f.replies.some(r=>r.id==='accepted'));assert.equal(f.calls.length,1);assert.equal(f.calls[0].target.ownerSubject,'owner');
 assert.doesNotMatch(JSON.stringify(f.catalogs),/fixture|secret|nativeCommand|directory/);
 const count=f.connections;f.credential.device={...f.credential.device,generation:2};assert.equal(f.link.status().lastAckAt,null);await until(()=>f.connections>count&&f.link.status().state==='online');
 f.enabled=false;f.bindings=true;await until(()=>f.catalogs.at(-1).agents.length===0);assert.equal(f.link.status().state,'online');
 f.bindings=false;await until(()=>f.link.status().state==='disabled');
});
test('a disconnected in-flight call is not duplicated or replied onto its replacement connection',async t=>{
 const f=await fixture(t);f.enabled=true;let release;f.executor=()=>new Promise(r=>release=r);
 f.beforeClose=()=>release?.({finished:true});
 f.link.start();await until(()=>f.link.status().state==='online');f.send('old');await until(()=>f.calls.length===1);
 try{
 const count=f.connections;f.current.socket.terminate();await until(()=>f.connections>count&&f.link.status().state==='online');f.send('busy');await until(()=>f.replies.some(r=>r.id==='busy'));
 assert.equal(f.replies.find(r=>r.id==='busy').error,'node_busy');assert.equal(f.calls.length,1);
 release({finished:true});await pause(50);assert.equal(f.replies.some(r=>r.id==='old'),false);
 f.executor=async()=>({finished:true});f.send('next');await until(()=>f.replies.some(r=>r.id==='next'));assert.equal(f.calls.length,2);
 }finally{release?.({finished:true});}
});
test('old credential generations cannot issue a command before the next reconnect tick',async t=>{
 const f=await fixture(t);f.enabled=true;f.link.start();await until(()=>f.link.status().state==='online');
 f.credential.device={...f.credential.device,generation:2};f.send('old-generation');await until(()=>f.link.status().state==='reconnecting'||f.connections>1);assert.equal(f.calls.length,0);
});

test('catalog readiness requires the current contents ACK, including before the next publishing tick',async t=>{
 const f=await fixture(t);f.enabled=true;f.link.start();await until(()=>f.link.status().catalogAcknowledged);
 assert.equal(f.link.status().acknowledgedAgents[0].registrationId,'agent');
 f.ack=false;f.enabled=false;f.bindings=true;
 assert.equal(f.link.status().state,'online');assert.equal(f.link.status().catalogAcknowledged,false);assert.deepEqual(f.link.status().acknowledgedAgents,[]);
 await until(()=>f.catalogs.at(-1).agents.length===0);
 const latest=f.catalogs.at(-1);f.current.socket.send(JSON.stringify({type:'ack',epoch:latest.epoch,seq:latest.seq}));
 await until(()=>f.link.status().catalogAcknowledged);assert.deepEqual(f.link.status().acknowledgedAgents,[]);
 f.current.socket.terminate();await until(()=>f.link.status().state==='reconnecting');assert.equal(f.link.status().catalogAcknowledged,false);
});

test('an old or future ACK cannot report catalog readiness even before the reconnect timer executes',async t=>{
 const f=await fixture(t);f.enabled=true;f.link.start();await until(()=>f.link.status().catalogAcknowledged);
 const now=Date.now;
 try{
  Date.now=()=>now()+25000;assert.equal(f.link.status().catalogAcknowledged,false);assert.deepEqual(f.link.status().acknowledgedAgents,[]);
  Date.now=()=>now()-25000;assert.equal(f.link.status().catalogAcknowledged,false);
 }finally{Date.now=now;}
 assert.equal(f.link.status().catalogAcknowledged,true);
});

test('removal of the last unused registration publishes an empty catalog and reconnects without tasks',async t=>{
 const f=await fixture(t);f.enabled=true;f.link.start();await until(()=>f.link.status().catalogAcknowledged);
 f.enabled=false;f.withdrawals=true;f.ack=false;
 assert.equal(f.link.status().catalogAcknowledged,false);
 await until(()=>f.catalogs.at(-1).agents.length===0);
 const latest=f.catalogs.at(-1);f.current.socket.send(JSON.stringify({type:'ack',epoch:latest.epoch,seq:latest.seq}));
 await until(()=>f.link.status().catalogAcknowledged);assert.deepEqual(f.link.status().acknowledgedAgents,[]);
 const count=f.connections;f.ack=true;f.current.socket.terminate();
 await until(()=>f.connections>count&&f.link.status().catalogAcknowledged);assert.deepEqual(f.catalogs.at(-1).agents,[]);
});
