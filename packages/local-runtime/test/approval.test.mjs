import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApproval, respondToApproval, expireApproval, recordApprovalDelivery, closeApproval } from '../src/index.ts';
const deadline = Date.parse('2026-09-17T00:15:00.000Z');
const scope = { hostInstanceId: 'host-1', attemptId: 'attempt-1', sessionBindingId: 'session-1', interactionId: 'approval-1' };
const request = { protocolVersion: 1, interactionKind: 'file_write', scope, revision: 3, expiresAt: new Date(deadline).toISOString() };
const response = { protocolVersion: 1, scope, responseId: 'response-1', expectedRevision: 3, decision: 'allow' };
const pending = () => createApproval(request);
const accept = () => respondToApproval(pending(), response, deadline - 100);
const hasCode = code => error => error.code === code;
test('accept emits one delivery intent without mutating pending or claiming applied', () => {
  const original = pending();
  const result = respondToApproval(original, response, deadline - 1);
  assert.equal(original.status, 'pending');
  assert.equal(result.state.status, 'dispatching');
  assert.deepEqual(result.effects, [{ type: 'deliver', response }]);
});
for (const key of Object.keys(scope)) {
  test(`reject response bound to another ${key}`, () => {
    assert.throws(() => respondToApproval(pending(), { ...response, scope: { ...scope, [key]: 'other' } }, deadline - 1), hasCode('scope_mismatch'));
  });
}
test('stale revision cannot approve the current request', () => {
  assert.throws(() => respondToApproval(pending(), { ...response, expectedRevision: 2 }, deadline - 1), hasCode('revision_mismatch'));
});
test('same response redelivery emits no second native action, also after snapshot serialization', () => {
  const accepted = accept();
  const restored = JSON.parse(JSON.stringify(accepted.state));
  const duplicate = respondToApproval(restored, structuredClone(response), deadline - 1);
  assert.equal(duplicate.outcome, 'duplicate');
  assert.equal(duplicate.state.status, 'dispatching');
  assert.deepEqual(duplicate.effects, []);
});
test('same ID with conflicting decision or revision is rejected', () => {
  for (const changed of [{ decision: 'deny' }, { expectedRevision: 4 }]) {
    assert.throws(() => respondToApproval(accept().state, { ...response, ...changed }, deadline - 1), hasCode('response_conflict'));
  }
});
test('second responder cannot replace the winning response', () => {
  assert.throws(() => respondToApproval(accept().state, { ...response, responseId: 'response-2', decision: 'deny' }, deadline - 1), hasCode('already_decided'));
});
test('deadline is exclusive: equality expires and only requests stop', () => {
  const result = respondToApproval(pending(), response, deadline);
  assert.equal(result.state.status, 'expired');
  assert.deepEqual(result.effects, [{ type: 'stop', reason: 'approval_timeout', request }]);
  assert.deepEqual(expireApproval(result.state, deadline + 1).effects, []);
});
test('timer expires an unanswered request; late approval cannot revive it', () => {
  const expired = expireApproval(pending(), deadline).state;
  assert.throws(() => respondToApproval(expired, response, deadline + 1), hasCode('already_decided'));
});
test('uncertain delivery does not authorize resending', () => {
  const unknown = recordApprovalDelivery(accept().state, response.responseId, 'unknown', deadline - 50);
  assert.equal(unknown.state.status, 'delivery_unknown');
  assert.deepEqual(unknown.effects, []);
  assert.deepEqual(respondToApproval(unknown.state, response, deadline - 1).effects, []);
  assert.equal(recordApprovalDelivery(unknown.state, response.responseId, 'native_accepted', deadline - 1).state.status, 'applied');
});
test('native rejection differs from an accepted deny decision', () => {
  const rejected = recordApprovalDelivery(accept().state, response.responseId, 'native_rejected', deadline - 1);
  assert.equal(rejected.state.status, 'rejected');
  const deny = respondToApproval(pending(), { ...response, decision: 'deny' }, deadline - 100);
  const acceptedDeny = recordApprovalDelivery(deny.state, response.responseId, 'native_accepted', deadline - 1);
  assert.equal(acceptedDeny.state.status, 'applied');
  assert.equal(acceptedDeny.state.response.decision, 'deny');
});
test('wrong response receipt cannot settle an interaction', () => {
  assert.throws(() => recordApprovalDelivery(accept().state, 'unrelated', 'native_accepted', deadline - 1), hasCode('response_mismatch'));
});
test('timeout while dispatching or uncertain emits stop once and ignores later native receipt', () => {
  for (const state of [accept().state, recordApprovalDelivery(accept().state, response.responseId, 'unknown', deadline - 1).state]) {
    const expired = expireApproval(state, deadline);
    assert.equal(expired.effects[0].type, 'stop');
    assert.equal(recordApprovalDelivery(expired.state, response.responseId, 'native_accepted', deadline + 1).state.status, 'expired');
    assert.deepEqual(respondToApproval(expired.state, response, deadline + 1).effects, []);
  }
});
test('late receipt performs deadline check even when the timer has not fired', () => {
  const late = recordApprovalDelivery(accept().state, response.responseId, 'native_accepted', deadline);
  assert.equal(late.state.status, 'expired');
  assert.equal(late.effects[0].type, 'stop');
});
test('request cleanup does not imply approval applied; late receipt cannot revive it', () => {
  const closed = closeApproval(accept().state);
  assert.equal(closed.state.status, 'closed');
  assert.equal(recordApprovalDelivery(closed.state, response.responseId, 'native_accepted', deadline - 1).state.status, 'closed');
  assert.deepEqual(respondToApproval(closed.state, response, deadline - 1).effects, []);
  assert.throws(() => respondToApproval(closeApproval(pending()).state, response, deadline - 1), hasCode('already_decided'));
});
test('applied approvals do not expire or change on a contradictory late receipt', () => {
  const applied = recordApprovalDelivery(accept().state, response.responseId, 'native_accepted', deadline - 1).state;
  assert.equal(expireApproval(applied, deadline).state.status, 'applied');
  assert.equal(recordApprovalDelivery(applied, response.responseId, 'native_rejected', deadline + 1).state.status, 'applied');
});
test('invalid clock cannot accidentally allow a response', () => {
  for (const now of [NaN, Infinity, -1, 1.5]) assert.throws(() => respondToApproval(pending(), response, now), hasCode('invalid_clock'));
});
