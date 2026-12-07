import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createConnection } from 'node:net';
import { DaemonStore,createDaemonChannel,readDaemonDescriptor,connectDaemonControl } from '../src/index.ts';
function dir(t){const path=mkdtempSync(join(tmpdir(),'fleet-daemon-channel-'));t.after(()=>rmSync(path,{recursive:true,force:true}));return path;}
const query={operation:'status',payload:{commandId:'command'}};
test('daemon channel rejects unauthenticated mutations, stale instances and oversized frames',async t=>{
 const directory=dir(t);let calls=0;const channel=await createDaemonChannel(directory,()=>{calls++;return null;});t.after(()=>channel.close());const d=readDaemonDescriptor(directory);
 await assert.rejects(connectDaemonControl({...d,token:'0'.repeat(64)}),/unauthorized/);
 await assert.rejects(connectDaemonControl({...d,daemonInstanceId:'old'}),/scope_mismatch/);
 const raw=createConnection(d.endpoint);raw.on('error',()=>{});raw.resume();const closed=new Promise(r=>raw.once('close',r));
 raw.write(JSON.stringify({protocolVersion:1,id:'request',daemonInstanceId:d.daemonInstanceId,...query})+'\n');await closed;assert.equal(calls,0);
 const oversized=createConnection(d.endpoint);oversized.on('error',()=>{});const oversizedClosed=new Promise(r=>oversized.once('close',r));oversized.write('x'.repeat(1024*1024+1));await oversizedClosed;
 const client=await connectDaemonControl(d);assert.equal(await client.request(query),null);client.close();assert.equal(calls,1);
});
test('daemon channel closes clients and drains async work before removing its descriptor',async t=>{
 const directory=dir(t);let entered,release;const started=new Promise(r=>entered=r);const gate=new Promise(r=>release=r);
 const channel=await createDaemonChannel(directory,async()=>{entered();await gate;return 'finished';});
 const client=await connectDaemonControl(readDaemonDescriptor(directory));const response=client.request(query);const rejected=assert.rejects(response,/disconnected/);await started;
 let complete=false;const closing=channel.close().then(()=>complete=true);await rejected;assert.equal(complete,false);release();await closing;
 assert.ok(!existsSync(join(directory,'daemon-control.json')));
});
test('lost admission reply preserves its transaction and identical resubmission has one receipt',async t=>{
 const directory=dir(t);let entered,release;const started=new Promise(r=>entered=r);const gate=new Promise(r=>release=r);
 const store=new DaemonStore(join(directory,'daemon.sqlite'));const scope={hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'binding'};
 const command={protocolVersion:1,commandId:'command',scope,issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()};
 const submit={operation:'submit',payload:{command,launch:{scope,stateDirectory:join(directory,'host')}}};
 const channel=await createDaemonChannel(directory,async r=>{
  if(r.operation==='submit'){const receipt=store.acceptStart(r.payload.command,r.payload.launch,Date.now());entered();await gate;return receipt;}
  return store.startReceipt(r.payload.commandId);
 });t.after(async()=>{release();await channel.close();store.close();});const d=readDaemonDescriptor(directory);
 const client=await connectDaemonControl(d);const response=client.request(submit);const rejected=assert.rejects(response,/disconnected/);await started;client.close();await rejected;release();
 const next=await connectDaemonControl(d);assert.equal((await next.request(query)).status,'accepted');assert.equal((await next.request(submit)).status,'accepted');next.close();
 assert.equal(store.startReceipts().length,1);assert.equal(store.hosts().length,1);
});

test('an authenticated long request is not disconnected by the 30-second idle timer',async t=>{
 const directory=dir(t),channel=await createDaemonChannel(directory,async()=>{await new Promise(r=>setTimeout(r,31000));return 'completed';});t.after(()=>channel.close());
 const client=await connectDaemonControl(readDaemonDescriptor(directory),40000);t.after(()=>client.close());
 assert.equal(await client.request(query),'completed');
});
