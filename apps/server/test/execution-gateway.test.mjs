import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes,createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {EXECUTION_PROTOCOL} from '@agent-console/contracts';
import {DeviceRegistry} from '../src/device-registry.ts';
import {DevicePairingService} from '../src/device-pairing.ts';
import {ExecutionDirectory} from '../src/execution-directory.ts';
import {attachExecutionGateway} from '../src/execution-gateway.ts';
const secret=()=>randomBytes(32).toString('base64url'),hash=v=>createHash('sha256').update(v).digest('hex');
const catalog=(revision=1)=>({agents:[{registrationId:'codex',agentRevision:1,grantRevision:revision,kind:'codex',version:'test',workspaceIds:['w']}],lifecycle:{instanceId:'instance',phase:'running',active:0}});
const request={selection:{taskId:'task',registrationId:'codex',workspaceId:'w',grantRevision:1},call:{operation:'task.inspect',payload:{taskId:'task'}}};
const wait=async predicate=>{for(let i=0;i<200;i++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}throw Error('condition_timeout');};
function registryFixture(t){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());let enabled=true;
 const devices=new DeviceRegistry(db,()=>{if(!enabled)throw Object.assign(Error('membership_removed'),{status:403});});
 const pairing=new DevicePairingService(devices),directory=new ExecutionDirectory(db,devices);
 function add(teamId='team',subject='user'){
  const credential=secret(),proof=secret(),p=devices.start({name:'Laptop',platform:'darwin',proofHash:hash(proof),credentialHash:hash(credential)});
  devices.approve(p.id,p.code,{teamId,subject,displayName:'User'});
  return {credential,device:devices.activate(p.id,proof,{teamId,ownerSubject:subject})};
 }
 return{db,devices,pairing,directory,add,disable:()=>enabled=false};
}
async function fixture(t,timeoutMs=1000){
 const f=registryFixture(t),server=createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin=`http://127.0.0.1:${server.address().port}`;
 const gateway=attachExecutionGateway(server,f.pairing,f.directory,()=>origin,timeoutMs);
 t.after(async()=>{await gateway.close();await new Promise(r=>server.close(r));});
 async function connect(identity){
  const messages=[],ws=new WebSocket(origin.replace('http:','ws:')+'/execution-link',EXECUTION_PROTOCOL,{headers:{Authorization:`Bearer ${identity.credential}`}});ws.on('error',()=>{});ws.on('message',raw=>messages.push(JSON.parse(raw)));
  await wait(()=>messages.some(m=>m.type==='welcome'));const epoch=messages[0].epoch;let seq=0;
  return{ws,messages,epoch,async publish(value=catalog()){const n=++seq;ws.send(JSON.stringify({type:'catalog',epoch,seq:n,...value}));await wait(()=>messages.some(m=>m.type==='ack'&&m.seq===n));},reply(call,data){ws.send(JSON.stringify({type:'reply',epoch,id:call.id,ok:true,data}));}};
 }
 return{...f,server,origin,gateway,connect};
}
test('directory persists tuple IDs, isolates teams, and rejects rollback/revival atomically',t=>{
 const f=registryFixture(t),a=f.add(),b=f.add('other');
 f.directory.apply(a.device,catalog());f.directory.apply(b.device,catalog());
 const id=f.directory.list('team')[0].id;assert.notEqual(id,f.directory.list('other')[0].id);assert.equal(f.directory.get('other',id),null);
 const second=new ExecutionDirectory(f.db,f.devices);second.apply(a.device,catalog());assert.equal(second.list('team')[0].id,id);
 assert.throws(()=>second.apply(a.device,{...catalog(),agents:[{...catalog().agents[0],workspaceIds:['changed']}]}),/catalog_conflict/);assert.equal(second.list('team')[0].workspaceId,'w');
 second.apply(a.device,{...catalog(),agents:[]});assert.equal(second.list('team')[0].published,false);
 assert.throws(()=>second.apply(a.device,catalog()),/catalog_conflict/);second.apply(a.device,catalog(3));assert.equal(second.list('team')[0].id,id);assert.equal(second.list('team')[0].published,true);
 assert.throws(()=>second.apply(a.device,catalog(2)),/catalog_conflict/);
 f.devices.revoke(a.device.id,{teamId:'team',subject:'user'});assert.deepEqual(second.list('team'),[]);assert.equal(second.list('other').length,1);
 f.disable();assert.deepEqual(second.list('other'),[]);
});
test('tool profiles survive real catalog transport and require both capability and immutable grant revision',async t=>{
 const f=await fixture(t),a=f.add(),c=await f.connect(a);await c.publish();
 const profiledRequest={...request,selection:{...request.selection,toolProfile:'fixed_files_v1'}};
 await assert.rejects(f.gateway.call('team',a.device.id,profiledRequest),/execution_tool_profile_unsupported/);
 assert.equal(c.messages.filter(m=>m.type==='call').length,0);
 const profiled={...catalog(2),capabilities:{sessionRecovery:1,toolProfiles:1},agents:[{...catalog(2).agents[0],toolProfile:'fixed_files_v1'}]};
 await c.publish(profiled);assert.equal(f.directory.list('team')[0].toolProfile,'fixed_files_v1');
 assert.equal(f.gateway.status('team',a.device.id).capabilities.toolProfiles,1);
 assert.throws(()=>f.directory.apply(a.device,{...profiled,agents:[{...profiled.agents[0],toolProfile:'workspace_development_v1'}]}),/execution_catalog_conflict/);
 assert.equal(f.directory.list('team')[0].toolProfile,'fixed_files_v1');
 const pending=f.gateway.call('team',a.device.id,{...profiledRequest,selection:{...profiledRequest.selection,grantRevision:2}});
 await wait(()=>c.messages.some(m=>m.type==='call'));const call=c.messages.find(m=>m.type==='call');
 assert.equal(call.request.selection.toolProfile,'fixed_files_v1');c.reply(call,{ok:true});assert.deepEqual(await pending,{ok:true});
});
test('real gateway requires ACK catalog, routes by authenticated team/device and serializes per device only',async t=>{
 const f=await fixture(t),a=f.add(),b=f.add('other'),ca=await f.connect(a),cb=await f.connect(b);
 assert.equal(f.gateway.online('team',a.device.id),false);await assert.rejects(f.gateway.call('team',a.device.id,request),/offline/);
 await ca.publish();await cb.publish();assert.equal(f.gateway.online('team',a.device.id),true);assert.equal(f.gateway.online('other',a.device.id),false);
 await assert.rejects(f.gateway.call('other',a.device.id,request),/offline/);
 const pa=f.gateway.call('team',a.device.id,request),pa2=f.gateway.call('team',a.device.id,request),pb=f.gateway.call('other',b.device.id,request);
 await wait(()=>ca.messages.some(m=>m.type==='call')&&cb.messages.some(m=>m.type==='call'));
 assert.equal(ca.messages.filter(m=>m.type==='call').length,1);
 cb.reply(cb.messages.find(m=>m.type==='call'),{device:'b'});assert.deepEqual(await pb,{device:'b'});
 ca.reply(ca.messages.find(m=>m.type==='call'),{device:'a'});assert.deepEqual(await pa,{device:'a'});
 await wait(()=>ca.messages.filter(m=>m.type==='call').length===2);ca.reply(ca.messages.filter(m=>m.type==='call')[1],{});await pa2;
 await ca.publish({...catalog(),agents:[]});assert.equal(f.directory.list('team')[0].published,false);
 const drain=f.gateway.call('team',a.device.id,request);await wait(()=>ca.messages.filter(m=>m.type==='call').length===3);ca.reply(ca.messages.filter(m=>m.type==='call')[2],{drain:true});assert.deepEqual(await drain,{drain:true});
});
test('replacement and credential rotation reject old RPC; restart requires a new catalog without changing resource ID',async t=>{
 const f=await fixture(t),a=f.add(),old=await f.connect(a);await old.publish();const resource=f.directory.list('team')[0].id;
 const pending=f.gateway.call('team',a.device.id,request);const rejected=assert.rejects(pending,/disconnected/);await wait(()=>old.messages.some(m=>m.type==='call'));
 const replacement=await f.connect(a);await rejected;assert.equal(f.gateway.online('team',a.device.id),false);await replacement.publish();
 const next=secret();f.devices.rotate(a.credential,{rotationId:randomUUID(),nextCredentialHash:hash(next),generation:1});
 await assert.rejects(f.gateway.call('team',a.device.id,request),/credential_rejected/);assert.equal(f.gateway.online('team',a.device.id),false);
 const current=await f.connect({...a,credential:next});await current.publish();assert.equal(f.directory.list('team')[0].id,resource);
 await f.gateway.close();const reboot=attachExecutionGateway(f.server,f.pairing,f.directory,()=>f.origin);t.after(()=>reboot.close());assert.equal(reboot.online('team',a.device.id),false);assert.equal(f.directory.list('team')[0].id,resource);
});
test('revocation, malformed epoch/sequence, wrong replies and timeout cannot confirm execution',async t=>{
 const f=await fixture(t,60);
 for(const kind of ['sequence','epoch','reply','timeout','revoked']){
  const a=f.add(),c=await f.connect(a);await c.publish();const closed=once(c.ws,'close');
  if(kind==='sequence'||kind==='epoch')c.ws.send(JSON.stringify({type:'catalog',epoch:kind==='epoch'?'wrong':c.epoch,seq:kind==='sequence'?1:2,...catalog()}));
  else {
   if(kind==='revoked')f.devices.revoke(a.device.id,{teamId:'team',subject:'user'});
   const pending=f.gateway.call('team',a.device.id,request),rejected=assert.rejects(pending,/disconnected|credential_rejected/);
   if(kind==='reply'){await wait(()=>c.messages.some(m=>m.type==='call'));c.ws.send(JSON.stringify({type:'reply',epoch:c.epoch,id:'wrong',ok:true,data:{}}));}
   await rejected;
  }
  await closed;assert.equal(f.gateway.online('team',a.device.id),false);
 }
});
test('handshake refuses browser headers, unknown identity and non-protocol upgrade without leaking details',async t=>{
 const f=await fixture(t),a=f.add();
 for(const [headers,protocol,status] of [[{Origin:f.origin},EXECUTION_PROTOCOL,400],[{Cookie:'x=y'},EXECUTION_PROTOCOL,400],[{Authorization:'Bearer '+secret()},EXECUTION_PROTOCOL,401],[{},'wrong',400],[{Host:'evil.invalid'},EXECUTION_PROTOCOL,400]]){
  const response=await new Promise((resolve,reject)=>{
   const ws=new WebSocket(f.origin.replace('http:','ws:')+'/execution-link',protocol,{headers:{Authorization:`Bearer ${a.credential}`,...headers}});ws.on('error',()=>{});ws.on('open',()=>reject(Error('unexpected_open')));
   ws.on('unexpected-response',(_req,res)=>{let body='';res.on('data',v=>body+=v);res.on('end',()=>{ws.terminate();resolve({status:res.statusCode,body});});});
  });assert.deepEqual(response,{status,body:''});
 }
});

test('worker fencing is rechecked after device queuing; stale control never reaches the socket',async t=>{
 const {ControlInbox}=await import('@agent-console/orchestration');
 const f=await fixture(t),a=f.add(),c=await f.connect(a);await c.publish();
 let now=10000;const inbox=new ControlInbox(f.db,()=>now),lease=inbox.acquire('old-worker',1000),guard=()=>inbox.assertLease(lease);
 const first=f.gateway.call('team',a.device.id,request,guard);
 await wait(()=>c.messages.some(m=>m.type==='call'));
 const second=f.gateway.call('team',a.device.id,request,guard),rejected=assert.rejects(second,/worker_lease_lost/);
 now=11000;inbox.acquire('new-worker',1000);
 c.reply(c.messages.find(m=>m.type==='call'),{ok:true});await first;await rejected;
 await assert.rejects(f.gateway.call('team',a.device.id,request,guard),/worker_lease_lost/);
 assert.equal(c.messages.filter(m=>m.type==='call').length,1);
 assert.equal(f.gateway.online('team',a.device.id),true);
});

test('worker ownership lost during asynchronous owner authentication blocks dispatch',async t=>{
 const {ControlInbox}=await import('@agent-console/orchestration');
 const f=await fixture(t),a=f.add(),c=await f.connect(a);await c.publish();
 let now=10000,releaseAuth;const inbox=new ControlInbox(f.db,()=>now),lease=inbox.acquire('old-worker',1000);
 const authenticate=f.pairing.authenticate.bind(f.pairing);
 f.pairing.authenticate=async secret=>{const identity=await authenticate(secret);await new Promise(resolve=>releaseAuth=resolve);return identity;};
 const pending=f.gateway.call('team',a.device.id,request,()=>inbox.assertLease(lease)),rejected=assert.rejects(pending,/worker_lease_lost/);
 await wait(()=>releaseAuth);now=11000;inbox.acquire('new-worker',1000);releaseAuth();await rejected;
 assert.equal(c.messages.filter(m=>m.type==='call').length,0);
});
