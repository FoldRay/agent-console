import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DeviceRegistry} from '../src/device-registry.ts';
import {DEVICE_PAIRING_TTL_MS,DEVICE_CREDENTIAL_TTL_MS,DEVICE_ROTATION_RETRY_MS} from '@agent-console/contracts';
const secret=()=>randomBytes(32).toString('base64url'),hash=v=>createHash('sha256').update(v).digest('hex');
function fixture(t,path=':memory:'){
 const db=new DatabaseSync(path);t.after(()=>db.close());
 let now=Date.now(),enabled=true;
 const requireOwner=(team,subject)=>{if(!enabled||!['a','b'].includes(team)||!['one','two'].includes(subject))throw Error('membership_denied');};
 const registry=new DeviceRegistry(db,requireOwner,()=>now),owner={teamId:'a',subject:'one',displayName:'Person One'};
 function start(){const proof=secret(),credential=secret(),input={name:'My laptop',platform:'darwin',proofHash:hash(proof),credentialHash:hash(credential)};return{...registry.start(input),proof,credential,input};}
 function activate(pair=start(),binding=owner){registry.approve(pair.id,pair.code,binding);return{pair,device:registry.activate(pair.id,pair.proof,{teamId:binding.teamId,ownerSubject:binding.subject})};}
 return{db,registry,owner,start,activate,advance:n=>now+=n,disable:()=>enabled=false,requireOwner};
}
test('pairing requires browser owner and local proof/confirmation; repeat activation does not duplicate or extend',t=>{
 const f=fixture(t),p=f.start();assert.deepEqual(f.registry.start(p.input),{id:p.id,code:p.code,expiresAt:p.expiresAt,intervalMs:5000});
 assert.deepEqual(f.registry.poll(p.id,p.proof),{state:'pending'});
 assert.throws(()=>f.registry.activate(p.id,p.proof,{teamId:'a',ownerSubject:'one'}),/pairing_pending/);
 assert.throws(()=>f.registry.poll(p.id,secret()),/proof_rejected/);
 assert.equal(f.registry.preview(p.code).name,'My laptop');
 f.registry.approve(p.id,p.code,f.owner);
 assert.throws(()=>f.registry.approve(p.id,p.code,{...f.owner,subject:'two'}),/already_claimed/);
 assert.throws(()=>f.registry.approve(p.id,p.code,{...f.owner,teamId:'b'}),/already_claimed/);
 assert.deepEqual(f.registry.approve(p.id,p.code,f.owner),{ok:true});
 assert.equal(f.registry.poll(p.id,p.proof).state,'approved');
 assert.throws(()=>f.registry.activate(p.id,p.proof,{teamId:'b',ownerSubject:'one'}),/owner_mismatch/);
 const device=f.registry.activate(p.id,p.proof,{teamId:'a',ownerSubject:'one'});f.advance(1000);
 assert.deepEqual(f.registry.activate(p.id,p.proof,{teamId:'a',ownerSubject:'one'}),device);
 assert.deepEqual(f.registry.authenticate(p.credential),device);
 assert.equal(f.registry.list(f.owner).length,1);
 assert.doesNotMatch(JSON.stringify(device),/credential|proof|rotation|previous/);
 assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM owned_devices').all()).includes(p.credential));
});
test('device lists, revocation and member checks preserve owner/team boundaries',t=>{
 const f=fixture(t),{pair,device}=f.activate();
 const another=f.activate(f.start(),{...f.owner,subject:'two'});
 assert.deepEqual(f.registry.list({teamId:'a',subject:'two'}).map(d=>d.id),[another.device.id]);
 assert.deepEqual(f.registry.list({teamId:'b',subject:'one'}),[]);
 assert.throws(()=>f.registry.revoke(device.id,{teamId:'a',subject:'two'}),/not_found/);
 f.disable();assert.throws(()=>f.registry.authenticate(pair.credential),/membership_denied/);assert.throws(()=>f.registry.list(f.owner),/membership_denied/);
});
test('revoke is idempotent and cannot be bypassed using an old pairing response',t=>{
 const f=fixture(t),{pair,device}=f.activate();
 f.registry.revoke(device.id,f.owner);f.registry.revoke(device.id,f.owner);
 assert.throws(()=>f.registry.authenticate(pair.credential),/credential_rejected/);
 assert.throws(()=>f.registry.activate(pair.id,pair.proof,{teamId:'a',ownerSubject:'one'}),/credential_rejected/);
 assert.throws(()=>f.registry.poll(pair.id,pair.proof),/credential_rejected/);
 assert.deepEqual(f.registry.list(f.owner),[]);
});
test('rotation recovers a lost response without allowing old-token uploads, changed retries or extended expiry',t=>{
 const f=fixture(t),{pair,device}=f.activate(),next=secret();f.advance(1000);
 const input={rotationId:randomUUID(),nextCredentialHash:hash(next),generation:device.generation};
 const result=f.registry.rotate(pair.credential,input);assert.equal(result.generation,2);
 assert.throws(()=>f.registry.authenticate(pair.credential),/credential_rejected/);
 assert.deepEqual(f.registry.authenticate(next),result);f.advance(1000);
 assert.deepEqual(f.registry.rotate(pair.credential,input),result);
 for(const patch of [{rotationId:randomUUID()},{nextCredentialHash:hash(secret())},{generation:2}])assert.throws(()=>f.registry.rotate(pair.credential,{...input,...patch}),/credential_rejected/);
 assert.throws(()=>f.registry.rotate(next,{...input,generation:2}),/rotation_conflict/);
 f.advance(DEVICE_ROTATION_RETRY_MS);assert.throws(()=>f.registry.rotate(pair.credential,input),/credential_rejected/);
 f.advance(DEVICE_CREDENTIAL_TTL_MS);assert.throws(()=>f.registry.authenticate(next),/credential_rejected/);
 assert.throws(()=>f.registry.rotate(next,{rotationId:randomUUID(),nextCredentialHash:hash(secret()),generation:2}),/credential_rejected/);
});
test('expired/invalid pairing, identity injection, duplicate credentials and limits fail atomically',t=>{
 const f=fixture(t),p=f.start();
 for(const patch of [{ownerSubject:'two'},{teamId:'b'},{name:' \n'},{platform:'plan9'},{proofHash:'bad'},{credentialHash:p.input.proofHash}])assert.throws(()=>f.registry.start({...p.input,...patch}),/invalid_pairing/);
 assert.throws(()=>f.registry.start({...p.input,proofHash:hash(secret())}),/pairing_conflict/);
 f.advance(DEVICE_PAIRING_TTL_MS);assert.throws(()=>f.registry.preview(p.code),/not_found/);assert.throws(()=>f.registry.poll(p.id,p.proof),/not_found/);
 for(let i=0;i<32;i++)f.activate();
 const p33=f.start();f.registry.approve(p33.id,p33.code,f.owner);
 assert.throws(()=>f.registry.activate(p33.id,p33.proof,{teamId:'a',ownerSubject:'one'}),/device_limit/);
 assert.equal(f.registry.poll(p33.id,p33.proof).state,'approved');
});
test('device identity and pending rotation persist across registry/database restart',t=>{
 const directory=mkdtempSync(join(tmpdir(),'fleet-pairing-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const path=join(directory,'registry.sqlite'),db=new DatabaseSync(path),owner={teamId:'a',subject:'one',displayName:'User'},check=()=>{};
 const registry=new DeviceRegistry(db,check),proof=secret(),credential=secret(),next=secret();
 const pair=registry.start({name:'Windows workstation',platform:'win32',proofHash:hash(proof),credentialHash:hash(credential)});
 registry.approve(pair.id,pair.code,owner);const device=registry.activate(pair.id,proof,{teamId:'a',ownerSubject:'one'});
 const rotation={rotationId:randomUUID(),nextCredentialHash:hash(next),generation:1},result=registry.rotate(credential,rotation);db.close();
 const reopened=new DatabaseSync(path);try{const second=new DeviceRegistry(reopened,check);assert.equal(second.authenticate(next).id,device.id);assert.deepEqual(second.rotate(credential,rotation),result);}finally{reopened.close();}
});

test('expired credentials cannot upload but the owner can read retained device metadata',t=>{
 const f=fixture(t),{pair,device}=f.activate();f.advance(DEVICE_CREDENTIAL_TTL_MS+1);
 assert.throws(()=>f.registry.authenticate(pair.credential),/credential_rejected/);
 assert.equal(f.registry.owned(device.id,f.owner).id,device.id);assert.equal(f.registry.list(f.owner)[0].id,device.id);
 assert.throws(()=>f.registry.owned(device.id,{teamId:'a',subject:'two'}),/not_found/);
 f.registry.revoke(device.id,f.owner);assert.throws(()=>f.registry.owned(device.id,f.owner),/not_found/);
});
