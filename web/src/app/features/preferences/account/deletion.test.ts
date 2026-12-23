import test from 'node:test';
import assert from 'node:assert/strict';
import { BackendError } from '../../../../backend/client';
import type { Deactivated, ErrorCode } from '../../../../backend/protocol.gen';
import { nothingSent, shownStep, stepOfAnswer, unresolvedDeletion } from './deletion';

test('only a clear answer says that an account was deleted', () => {
  const step = (answer: Deactivated) => stepOfAnswer(answer).t;
  assert.equal(step({ t: 'closed', recorded: true, removed: true }), 'going');
  assert.equal(step({ t: 'closed', recorded: true, removed: false, error: 'full' }), 'stopped');
  assert.equal(step({ t: 'closed', recorded: false, removed: false }), 'unrecorded');
  assert.equal(step({ t: 'unknown', look: 'deleted' }), 'going');
  (['open', 'sessionEnded', 'unreachable', 'underWay'] as const).forEach((look) =>
    assert.deepEqual(stepOfAnswer({ t: 'unknown', look }), { t: 'notKnown', look })
  );
  assert.equal(step({ t: 'somethingNew' } as unknown as Deactivated), 'notKnown');
});

test('a failure that may have come after the request leaves the outcome open', () => {
  const says = (code: ErrorCode) => nothingSent(new BackendError({ code, message: '' }));
  assert.ok((['matrix', 'cancelled', 'conflict', 'storage'] as const).every(says));
  assert.ok(!(['timeout', 'network', 'internal'] as const).some(says));
  assert.equal(nothingSent(new Error('gone')), false);
});

test('without an attempt of its own a window shows what the device has noted', () => {
  const at = { sending: false, wasNoted: false, justOver: false };
  assert.equal(shownStep(at).t, 'ask');
  assert.equal(shownStep({ ...at, noted: 'underWay' }).t, 'otherWindow');
  assert.equal(shownStep({ ...at, noted: 'notKnown' }).t, 'notKnown');
  assert.equal(shownStep({ ...at, noted: 'onProviderPage' }).t, 'page');
  assert.equal(shownStep({ ...at, noted: 'confirmed' }).t, 'unrecorded');
});

test('the note of its own attempt is not taken for another window', () => {
  const at = { noted: 'underWay' as const, wasNoted: true };
  assert.equal(shownStep({ ...at, sending: true, justOver: false }).t, 'ask');
  assert.equal(shownStep({ ...at, sending: false, justOver: true }).t, 'ask');
});

test('an open outcome goes once a later look took the note away, and never before', () => {
  const own = { t: 'notKnown' } as const;
  const at = { own, sending: false, justOver: false };
  // Nothing was heard of the note: that is no word that the account is there.
  assert.equal(shownStep({ ...at, wasNoted: false }).t, 'notKnown');
  assert.equal(shownStep({ ...at, wasNoted: true, noted: 'notKnown' }).t, 'notKnown');
  assert.equal(shownStep({ ...at, wasNoted: true }).t, 'ask');
});

test('it waits for an answer only as long as one can come', () => {
  const own = { t: 'notKnown', look: 'underWay' } as const;
  const at = { own, sending: false, wasNoted: true, justOver: false };
  assert.deepEqual(shownStep({ ...at, noted: 'underWay' }), own);
  assert.deepEqual(shownStep({ ...at, noted: 'notKnown' }), { t: 'notKnown' });
  const open = { t: 'notKnown', look: 'open' } as const;
  assert.deepEqual(shownStep({ ...at, own: open, noted: 'notKnown' }), open);
});

test('all but a confirmed deletion is told before the account is removed here', () => {
  assert.equal(unresolvedDeletion(undefined), false);
  assert.equal(unresolvedDeletion('confirmed'), false);
  assert.ok((['underWay', 'notKnown', 'onProviderPage'] as const).every(unresolvedDeletion));
});
