import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import {consoleScope} from '@agent-console/contracts';
import {DeviceRegistry} from '../src/device-registry.ts';
import {DevicePairingService} from '../src/device-pairing.ts';

const secret = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const owner = {teamId:consoleScope.teamId,subject:consoleScope.ownerSubject,displayName:'Agent Console'};
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const registry = new DeviceRegistry(db,(scope,subject) => {
    assert.equal(scope,owner.teamId);
    assert.equal(subject,owner.subject);
  });
  const service = new DevicePairingService(registry);
  const proof = secret(), credential = secret();
  const pair = registry.start({name:'Computer',platform:'linux',proofHash:digest(proof),credentialHash:digest(credential)});
  return {registry,service,proof,credential,pair};
}
test('approving a device activates only its original proof and the console scope', async t => {
  const {registry,service,proof,credential,pair} = setup(t);
  const code = {code:pair.code};
  assert.equal(service.preview(owner.subject,code).id,pair.id);
  assert.throws(() => registry.activate(pair.id,proof,consoleScope),/pairing_pending/);
  service.approve(owner,{...code,id:pair.id});
  assert.throws(() => registry.activate(pair.id,secret(),consoleScope),/pairing_proof_rejected/);
  assert.throws(() => registry.activate(pair.id,proof,{...consoleScope,ownerSubject:'other'}),/pairing_owner_mismatch/);
  const device = registry.activate(pair.id,proof,consoleScope);
  assert.equal((await service.authenticate(credential)).id,device.id);
  assert.equal(registry.activate(pair.id,proof,consoleScope).id,device.id);
  assert.deepEqual(registry.list(owner),[device]);
});
test('revoking a paired device takes effect on its next native request', async t => {
  const {registry,service,proof,credential,pair} = setup(t);
  service.approve(owner,{id:pair.id,code:pair.code});
  const device = registry.activate(pair.id,proof,consoleScope);
  registry.revoke(device.id,owner);
  await assert.rejects(service.authenticate(credential),/device_credential_rejected/);
  assert.deepEqual(registry.list(owner),[]);
});
