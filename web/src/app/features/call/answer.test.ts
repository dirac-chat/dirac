import test from 'node:test';
import assert from 'node:assert/strict';
import { answerBlocked } from './answer';

const facts = {
  callsDisabled: false,
  webrtcMissing: false,
  permissionsKnown: true,
  canCall: true,
  inOtherCall: false,
};

test('a ring is answered only once the room says the account may join its call', () => {
  assert.deepEqual(answerBlocked(facts), { blocked: false });
  assert.deepEqual(answerBlocked({ ...facts, permissionsKnown: false, canCall: false }), {
    blocked: true,
  });
  assert.equal(answerBlocked({ ...facts, canCall: false }).blocked, true);
  assert.match(answerBlocked({ ...facts, canCall: false }).reason ?? '', /permission/);
  assert.match(answerBlocked({ ...facts, inOtherCall: true }).reason ?? '', /current call/);
  assert.match(
    answerBlocked({ ...facts, callsDisabled: true, permissionsKnown: false }).reason ?? '',
    /disabled/
  );
});
