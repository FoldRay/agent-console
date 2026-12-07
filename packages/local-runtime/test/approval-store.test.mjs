import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { ApprovalStore, dispatchApproval } from '../src/approval-store.ts';
const deadline = Date.parse('2026-09-17T01:00:00.000Z');
const scope = { hostInstanceId: 'host-1', attemptId: 'attempt-1', sessionBindingId: 'session-1', interactionId: 'interaction-1' };
const request = { protocolVersion: 1, interactionKind: 'file_write', scope, revision: 1, expiresAt: new Date(deadline).toISOString() };
const response = { protocolVersion: 1, scope, responseId: 'response-1', expectedRevision: 1, decision: 'allow' };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-approval-')); const path = join(dir, 'approval.sqlite'); const handles = [];
  const open = () => { const s = new ApprovalStore(path); handles.push(s); return s; };
  t.after(() => { for (const s of handles) { try { s.close(); } catch {} } rmSync(dir, { recursive: true, force: true }); });
  const store = open(); store.register(request, deadline - 100);
  return { path, store, open };
}
const port = () => ({ deliver: async () => 'native_accepted', stop: async () => 'stop_confirmed' });
test('state, outbox and history survive close/reopen; duplicate response creates no second effect', t => {
  const f = fixture(t); f.store.respond(response, deadline - 99); const before = f.store.outbox(scope); f.store.close();
  const reopened = f.open(); assert.equal(reopened.get(scope).status, 'dispatching');
  reopened.respond(response, deadline - 98); assert.deepEqual(reopened.outbox(scope), before);
  assert.deepEqual(reopened.history(scope).map(r => r.event), ['registered', 'response_received']);
});
test('outbox insert failure rolls back the response and journal together', t => {
  const { store, path } = fixture(t); const db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON approval_outbox BEGIN SELECT RAISE(ABORT, 'injected failure'); END;");
  assert.throws(() => store.respond(response, deadline - 99));
  assert.equal(store.get(scope).status, 'pending'); assert.deepEqual(store.outbox(scope), []);
  assert.equal(store.history(scope).length, 1); db.exec('DROP TRIGGER fail_outbox'); db.close();
  store.respond(response, deadline - 98); assert.equal(store.outbox(scope).length, 1);
});
test('claim survives abrupt child exit and is never claimed again', t => {
  const f = fixture(t); f.store.respond(response, deadline - 99); f.store.close();
  const moduleURL = new URL('../src/approval-store.ts', import.meta.url).href;
  const script = `import {ApprovalStore} from ${JSON.stringify(moduleURL)}; const s=new ApprovalStore(${JSON.stringify(f.path)}); s.claim(${JSON.stringify(scope)},${deadline - 98}); process.exit(23);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 23, child.stderr);
  const reopened = f.open(); assert.equal(reopened.get(scope).status, 'delivery_unknown');
  assert.equal(reopened.outbox(scope)[0].status, 'claimed'); assert.equal(reopened.claim(scope, deadline - 97), undefined);
  const receiptRef = reopened.inspectClaim(scope, reopened.outbox(scope)[0].effectId);
  assert.ok(receiptRef);
  reopened.settle(scope, receiptRef.effectId, receiptRef.claimToken, 'native_rejected', deadline - 96);
  assert.equal(reopened.get(scope).status, 'rejected');
  assert.equal(reopened.inspectClaim(scope, receiptRef.effectId), undefined);
});
test('two real processes cannot claim the same effect', async t => {
  const f = fixture(t); f.store.respond(response, deadline - 99); f.store.close();
  const moduleURL = new URL('../src/approval-store.ts', import.meta.url).href;
  const script = `import {ApprovalStore} from ${JSON.stringify(moduleURL)}; const s=new ApprovalStore(${JSON.stringify(f.path)}); console.log(JSON.stringify(s.claim(${JSON.stringify(scope)},${deadline - 98})??null)); s.close();`;
  const run = promisify(execFile);
  const results = await Promise.all([1, 2].map(() => run(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000 })));
  assert.equal(results.map(r => JSON.parse(r.stdout)).filter(Boolean).length, 1);
  assert.equal(f.open().outbox(scope)[0].status, 'claimed');
});
test('dispatch exposes committed unknown state to native port, then records native acceptance', async t => {
  const { store, open } = fixture(t); store.respond(response, deadline - 99); const observer = open(); let count = 0;
  await dispatchApproval(store, scope, { ...port(), deliver: async (r, effectId) => {
    count++; assert.deepEqual(r, response); assert.equal(observer.get(scope).status, 'delivery_unknown');
    assert.equal(observer.outbox(scope)[0].effectId, effectId); assert.equal(observer.outbox(scope)[0].status, 'claimed');
    return 'native_accepted';
  } }, () => deadline - 98);
  await dispatchApproval(store, scope, port(), () => deadline - 97);
  assert.equal(count, 1); assert.equal(store.get(scope).status, 'applied'); assert.equal(store.outbox(scope)[0].status, 'done');
});
test('throwing native send persists unknown and does not retry', async t => {
  const { store } = fixture(t); store.respond(response, deadline - 99); let count = 0;
  const p = { ...port(), deliver: async () => { count++; throw new Error('lost pipe'); } };
  await dispatchApproval(store, scope, p, () => deadline - 98);
  await dispatchApproval(store, scope, p, () => deadline - 97);
  assert.equal(count, 1); assert.equal(store.get(scope).status, 'delivery_unknown'); assert.equal(store.outbox(scope)[0].status, 'unknown');
});
test('native success followed by failed receipt transaction stays unknown without resending', async t => {
  const { store, path } = fixture(t); store.respond(response, deadline - 99); const db = new DatabaseSync(path); let count = 0;
  const p = { ...port(), deliver: async () => {
    count++; db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON approval_journal WHEN NEW.event='delivery_state' BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;");
    return 'native_accepted';
  } };
  await assert.rejects(dispatchApproval(store, scope, p, () => deadline - 98));
  assert.equal(store.get(scope).status, 'delivery_unknown'); assert.equal(store.outbox(scope)[0].status, 'claimed');
  db.exec('DROP TRIGGER fail_receipt'); db.close();
  assert.equal(await dispatchApproval(store, scope, p, () => deadline - 97), undefined); assert.equal(count, 1);
});
test('expiry before claim cancels delivery and dispatches one stop with real confirmation', async t => {
  const { store } = fixture(t); store.respond(response, deadline - 99); let stops = 0;
  const p = { deliver: async () => assert.fail('late allow'), stop: async () => { stops++; return 'stop_confirmed'; } };
  await dispatchApproval(store, scope, p, () => deadline);
  await dispatchApproval(store, scope, p, () => deadline + 1);
  assert.equal(stops, 1); assert.equal(store.get(scope).status, 'expired');
  assert.deepEqual(store.outbox(scope).map(r => [r.kind, r.status]), [['deliver', 'cancelled'], ['stop', 'done']]);
});
test('stop delivery uncertainty remains visible and requires reconciliation', async t => {
  const { store } = fixture(t);
  const claim = await dispatchApproval(store, scope, { ...port(), stop: async () => 'unknown' }, () => deadline);
  assert.equal(store.outbox(scope)[0].status, 'unknown'); assert.equal(store.claim(scope, deadline + 1), undefined);
  store.settle(scope, claim.effectId, claim.claimToken, 'stop_confirmed', deadline + 2);
  assert.equal(store.outbox(scope)[0].status, 'done'); assert.equal(store.get(scope).status, 'expired');
});
test('late native acceptance cannot revive expired approval and is retained in history', t => {
  const { store } = fixture(t); store.respond(response, deadline - 99); const claim = store.claim(scope, deadline - 98);
  store.expire(scope, deadline); store.settle(scope, claim.effectId, claim.claimToken, 'native_accepted', deadline + 1);
  assert.equal(store.get(scope).status, 'expired');
  assert.ok(store.history(scope).some(row => row.event === `receipt:native_accepted:${claim.effectId}`));
  assert.equal(store.outbox(scope).find(r => r.kind === 'stop').status, 'pending');
});
test('cleanup cancels unclaimed delivery', t => {
  const { store } = fixture(t); store.respond(response, deadline - 99); store.closeInteraction(scope, deadline - 98);
  assert.equal(store.claim(scope, deadline - 97), undefined); assert.equal(store.outbox(scope)[0].status, 'cancelled');
});
test('full scope and claim token isolate receipt recording; reused interaction IDs are separate', t => {
  const { store } = fixture(t); const otherScope = { ...scope, attemptId: 'attempt-2' };
  store.register({ ...request, scope: otherScope }, deadline - 99); store.respond(response, deadline - 98);
  const claim = store.claim(scope, deadline - 97);
  assert.throws(() => store.settle(otherScope, claim.effectId, claim.claimToken, 'native_accepted', deadline - 96), /claim_mismatch/);
  assert.throws(() => store.settle(scope, claim.effectId, 'wrong', 'native_accepted', deadline - 96), /claim_mismatch/);
  assert.equal(store.get(otherScope).status, 'pending');
  assert.throws(() => store.register({ ...request, revision: 2 }, deadline - 96), /request_conflict/);
});
test('store rejects unknown format version without resetting it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-version-')); const path = join(dir, 'db.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path); db.exec('PRAGMA user_version=99');
  assert.throws(() => new ApprovalStore(path), /unsupported_store_version/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 99); db.close();
});
test('corrupt state fails closed rather than recreating a pending approval', t => {
  const { store, path } = fixture(t); const db = new DatabaseSync(path);
  db.exec("UPDATE approvals SET snapshot='{}'"); db.close();
  assert.throws(() => store.claim(scope, deadline - 99), /invalid_snapshot/);
});

test('v1 retained approvals are read-only compatible and migration preserves unknown delivery without replay', async t => {
  const f = fixture(t); f.store.respond(response, deadline - 99); const claim = f.store.claim(scope, deadline - 98); f.store.close();
  const db = new DatabaseSync(f.path); t.after(() => db.close()); db.exec('PRAGMA user_version=1');
  const tables = ['approvals', 'approval_journal', 'approval_outbox'];
  const snapshot = () => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const { readApprovalSnapshot } = await import('../src/approval-store.ts');
  assert.equal(readApprovalSnapshot(f.path, scope).status, 'delivery_unknown');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  const migrated = f.open();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2); assert.deepEqual(snapshot(), before);
  assert.equal(migrated.claim(scope, deadline - 97), undefined);
  assert.deepEqual(migrated.inspectClaim(scope, claim.effectId), claim);
  assert.equal(readApprovalSnapshot(f.path, scope).status, 'delivery_unknown');
});
test('invalid v1 approval history rolls back the version and leaves all delivery records untouched', t => {
  const f = fixture(t); f.store.respond(response, deadline - 99); f.store.close();
  const db = new DatabaseSync(f.path); t.after(() => db.close());
  db.exec("PRAGMA user_version=1; UPDATE approval_journal SET snapshot='{}' WHERE event='registered'");
  const before = db.prepare('SELECT * FROM approval_outbox').all();
  assert.throws(() => new ApprovalStore(f.path), /invalid_snapshot/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.deepEqual(db.prepare('SELECT * FROM approval_outbox').all(), before);
});
