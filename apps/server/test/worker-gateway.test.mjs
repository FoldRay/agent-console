import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { ControlInbox } from '@agent-console/orchestration';
import { WorkerGatewayClient } from '@agent-console/orchestration/runtime/worker-gateway-client';
import { startWorkerGateway } from '../src/worker-gateway.ts';

async function fixture(t){
 const db=new DatabaseSync(':memory:');let now=10000;const inbox=new ControlInbox(db,()=>now),lease=inbox.acquire('worker-a',1000),credential=randomBytes(32).toString('base64url');
 const calls=[],authorized=[];
 const resource={id:'fleet-device-a',deviceId:'device-a',teamId:'team-a',registrationId:'codex',workspaceId:'work',agentRevision:1,grantRevision:1,kind:'codex',version:'fixture',published:true,deviceName:'Test',platform:'darwin'};
 const context={inbox,rpc:{online:()=>true,call:async(input,guard)=>{guard();calls.push(input);return {legacy:true};}},directory:{list:team=>team==='team-a'?[resource]:[]},gateway:{status:()=>({online:true,lifecycle:{phase:'running',active:0}}),call:async(team,device,input,guard)=>{guard();calls.push({team,device,input});return {device:true};}},authorize:async request=>{authorized.push(request);}};
 const server=await startWorkerGateway({credential,context:team=>team==='team-a'?context:undefined});
 t.after(async()=>{await server.close();db.close();});
 const client=new WorkerGatewayClient({url:server.url,credential:()=>credential,teamId:'team-a',lease});
 const raw=(input,headers={})=>fetch(server.url,{method:'POST',headers:{Authorization:`Bearer ${credential}`,'Content-Type':'application/json',...headers},body:JSON.stringify(input)});
 const envelope=(operation,payload={})=>({teamId:'team-a',lease:{owner:lease.owner,epoch:lease.epoch},operation,payload});
 return {inbox,lease,credential,server,client,context,calls,authorized,raw,envelope,setClock:value=>now=value};
}

test('private HTTP gateway supplies team snapshot and routes real serialized worker calls',async t=>{
 const {client,calls}=await fixture(t);
 assert.equal(client.rpc.online(),false);await client.refresh();assert.equal(client.rpc.online(),true);
 assert.equal(client.directory.list('team-a').length,1);assert.deepEqual(client.directory.list('team-b'),[]);assert.equal(client.directory.get('team-b','fleet-device-a'),null);
 assert.equal(client.gateway.online('team-a','device-a'),true);assert.equal(client.gateway.online('team-b','device-a'),false);
 assert.deepEqual(await client.rpc.call({operation:'inventory',payload:{}}),{legacy:true});
 const request={selection:{taskId:'task',registrationId:'codex',workspaceId:'work',grantRevision:1},call:{operation:'task.inspect',payload:{taskId:'task'}}};
 assert.deepEqual(await client.gateway.call('team-a','device-a',request),{device:true});
 await assert.rejects(client.gateway.call('team-b','device-a',request),/worker_team_mismatch/);assert.equal(calls.length,2);
});

test('control authorization reads original pending identity from durable inbox, not a caller override',async t=>{
 const {client,inbox,authorized,raw,envelope}=await fixture(t);
 const input={teamId:'team-a',actorId:'original-user',requestId:'cancel-one',operation:'run.cancel',payload:{runId:'run-one'}};
 const receipt=inbox.enqueue(input);await client.authorize(receipt.id);
 assert.deepEqual(authorized[0],{id:receipt.id,...input});
 const malicious=await raw(envelope('control.authorize',{id:receipt.id,actorId:'administrator'}));assert.equal(malicious.status,400);assert.equal(authorized.length,1);
 const other=inbox.enqueue({...input,teamId:'team-b'});await assert.rejects(client.authorize(other.id),/control_not_found/);
});

test('stale leases cannot read or dispatch and stale snapshot is cleared on connection failure',async t=>{
 const {client,inbox,calls,setClock}=await fixture(t);await client.refresh();setClock(11000);inbox.acquire('replacement',1000);
 await assert.rejects(client.refresh(),/worker_lease_lost/);assert.equal(client.rpc.online(),false);assert.equal(client.gateway.online('team-a','device-a'),false);
 await assert.rejects(client.rpc.call({operation:'inventory',payload:{}}),/worker_lease_lost/);assert.equal(calls.length,0);
});

test('credential, browser headers, malformed envelopes and unknown operations are refused before domain calls',async t=>{
 const {raw,envelope,calls,credential}=await fixture(t);
 const auth=await raw(envelope('snapshot'),{Authorization:'Bearer incorrect'});assert.equal(auth.status,401);
 for(const headers of [{Origin:'https://untrusted.test'},{Cookie:'user=someone'},{'Content-Type':'text/plain'}])assert.equal((await raw(envelope('snapshot'),headers)).status,400);
 for(const input of [{...envelope('snapshot'),actorId:'admin'},envelope('shell.exec'),{...envelope('snapshot'),lease:{owner:'worker-a',epoch:1,expiresAt:Infinity}},envelope('snapshot',{unexpected:true})]){
  const response=await raw(input);assert.equal(response.status,400);assert.equal((await response.text()).includes(credential),false);
 }
 assert.equal(calls.length,0);
});

test('lease is checked again after asynchronous control authorization before accepting the response',async t=>{
 const {client,inbox,context,setClock}=await fixture(t);
 const receipt=inbox.enqueue({teamId:'team-a',actorId:'user',requestId:'one',operation:'run.cancel',payload:{}});
 context.authorize=async()=>{setClock(11000);inbox.acquire('replacement',1000);};
 await assert.rejects(client.authorize(receipt.id),/worker_lease_lost/);
});
