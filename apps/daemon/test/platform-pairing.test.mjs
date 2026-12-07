import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PlatformPairing,platformOrigin} from '../src/platform-pairing.ts';
import {DeviceRegistry} from '../../server/src/device-registry.ts';
import {runLocalDaemon} from '../src/local-daemon.ts';
import {readDaemonDescriptor,connectDaemonControl} from '@agent-console/local-runtime/daemon-channel';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {consoleScope} from '@agent-console/contracts';
const exec=promisify(execFile);
function fixture(t){
 const directory=mkdtempSync(join(tmpdir(),'fleet-platform-pair-')),db=new DatabaseSync(':memory:');
 let now=Date.now(),loseRotation=false,requests=[];
 const registry=new DeviceRegistry(db,()=>{},()=>now);
 const transport=async(url,options)=>{
   const path=new URL(url).pathname,body=JSON.parse(options.body),token=options.headers.authorization?.slice(7);requests.push({path,body});
   try{let data;if(path==='/device-pairing/start')data=registry.start(body);else if(path.endsWith('/poll'))data=registry.poll(path.split('/')[2],token);else if(path.endsWith('/activate'))data=registry.activate(path.split('/')[2],token,body);else if(path==='/device-credentials/status')data=registry.authenticate(token);else{data=registry.rotate(token,body);if(loseRotation){loseRotation=false;throw Error('reply lost after commit');}}
     return Response.json(data);
   }catch(error){if(error.status)return Response.json({error:error.message},{status:error.status});throw error;}
 };
 let local=new PlatformPairing(directory,transport);
 t.after(async()=>{await local.close();db.close();rmSync(directory,{recursive:true,force:true});});
 return{directory,registry,get local(){return local;},requests,lose:()=>loseRotation=true,advance:n=>now+=n,restart:async()=>{await local.close();local=new PlatformPairing(directory,transport);}};
}
test('daemon stores pairing secrets privately and recovers binding plus a lost rotation after restart',async t=>{
 const f=fixture(t);assert.deepEqual(f.local.status(),{state:'unpaired'});
 const input={origin:'https://fleet.example.com',name:'My computer',allowLoopback:false};
 const start=await f.local.begin(input);assert.equal(start.state,'awaiting_confirmation');
 assert.equal((await f.local.begin(input)).pairing.id,start.pairing.id);
 assert.equal((await f.local.inspect()).approval.state,'pending');
 const owner={teamId:consoleScope.teamId,subject:consoleScope.ownerSubject,displayName:'Agent Console'};f.registry.approve(start.pairing.id,start.pairing.code,owner);
 const approved=await f.local.inspect();assert.equal(approved.approval.ownerSubject,consoleScope.ownerSubject);
 await assert.rejects(f.local.confirm({...consoleScope,ownerSubject:'wrong'}),/pairing_owner_mismatch/);
 const paired=await f.local.confirm(consoleScope);assert.equal(paired.state,'paired');
 const original=f.local.credential();assert.ok(original.secret);
 assert.ok(!JSON.stringify(paired).includes(original.secret));
 assert.doesNotMatch(JSON.stringify(f.requests),new RegExp(original.secret));
 if(process.platform!=='win32'){assert.equal(statSync(join(f.directory,'platform-identity')).mode&0o777,0o700);assert.equal(statSync(join(f.directory,'platform-identity/identity.sqlite')).mode&0o777,0o600);}
 f.lose();await assert.rejects(f.local.renew(),/platform_unavailable/);f.advance(180_000);await f.restart();
 const renewed=await f.local.renew();assert.equal(renewed.device.id,paired.device.id);assert.equal(renewed.device.generation,2);
 assert.equal(f.requests.at(-1).path,'/device-credentials/status');
 assert.throws(()=>f.registry.authenticate(original.secret),/credential_rejected/);
 assert.equal(f.registry.authenticate(f.local.credential().secret).generation,2);
 await f.local.forget();assert.equal(f.local.credential(),null);assert.deepEqual(f.local.status(),{state:'unpaired'});
});
test('automatic pairing leaves a different console scope unbound',async t=>{
 const f=fixture(t);
 const result=await f.local.begin({origin:'https://fleet.example.com',name:'Computer',allowLoopback:false});
 f.registry.approve(result.pairing.id,result.pairing.code,{teamId:'other',subject:'other',displayName:'Other'});
 f.local.start();
 const deadline=Date.now()+6000;
 while(!f.local.status().diagnostic && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(f.local.status().diagnostic,'pairing_owner_mismatch');
 assert.equal(f.local.status().state,'awaiting_confirmation');
 assert.equal(f.local.credential(),null);
 assert.equal(f.requests.some(request=>request.path.endsWith('/activate')),false);
});
test('native origin rejects remote plaintext and secret-bearing URLs; malformed response cannot establish identity',async t=>{
 for(const value of ['http://fleet.example.com','https://fleet.example.com/','https://a:b@fleet.example.com','https://fleet.example.com?secret=x','https://fleet.example.com/path'])assert.throws(()=>platformOrigin(value,true),/invalid_platform_origin/);
 assert.throws(()=>platformOrigin('http://127.0.0.1:4312'),/invalid_platform_origin/);
 assert.equal(platformOrigin('http://127.0.0.1:4312',true),'http://127.0.0.1:4312');
 const directory=mkdtempSync(join(tmpdir(),'fleet-pair-invalid-')),local=new PlatformPairing(directory,async()=>Response.json({id:'wrong',proof:'private'}));t.after(async()=>{await local.close();rmSync(directory,{recursive:true,force:true});});
 await assert.rejects(local.begin({origin:'https://fleet.example.com',name:'Name',allowLoopback:false}),/invalid_platform_response/);
 assert.equal(local.status().state,'starting');assert.doesNotMatch(JSON.stringify(local.status()),/proof|private|credential/);
});
test('real CLI and daemon IPC expose safe status and cannot inject a device credential',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'fleet-platform-cli-')),controller=new AbortController();let ready;
 const started=new Promise(r=>ready=r),done=runLocalDaemon({dataDirectory:directory,hosts:[],pollIntervalMs:100},controller.signal,ready);await started;
 t.after(async()=>{controller.abort();await done;rmSync(directory,{recursive:true,force:true});});
 const cli=join(import.meta.dirname,'../../cli/bin/run.mjs');
 const output=await exec(process.execPath,[cli,'platform','status','--data-dir',directory,'--json']);
 const result=JSON.parse(output.stdout);assert.equal(result.ok,true);assert.equal(result.data.state,'unpaired');assert.equal(result.data.observation,null);assert.equal(result.data.execution.state,'unpaired');
 const client=await connectDaemonControl(readDaemonDescriptor(directory));try{
  const lifecycle=await client.request({operation:'daemon.lifecycle',payload:{}});assert.equal(lifecycle.platformConnection,'not_checked');assert.deepEqual(lifecycle.observation,result.data.observation);
  assert.throws(()=>client.request({operation:'platform.pair',payload:{origin:'https://fleet.example.com',name:'Name',allowLoopback:false,credential:'injected'}}),/invalid_request/);
 }finally{client.close();}
});
