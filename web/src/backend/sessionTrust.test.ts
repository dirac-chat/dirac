import test from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from './protocol.gen';
import { freshSessionVerification, shownSession } from './sessionTrust';
import { recoveryNeed } from '../app/features/recovery/recoveryNeed';
import { messageKeysStatus } from '../app/features/recovery/messageKeys';

const session = (fields: Partial<Session> = {}): Session => ({
  userId: '@me:example.org',
  deviceId: 'DEVICE',
  homeserver: 'https://matrix.example.org',
  sync: 'running',
  refused: false,
  roomListLoaded: true,
  recovery: 'incomplete',
  verified: true,
  verificationError: false,
  verificationChecking: false,
  identityReplaced: false,
  identityDamaged: false,
  identityMissing: false,
  ...fields,
});

const backup = { state: 'enabled', backupAvailable: true, restoreFailed: false } as const;

test('a lost message shows the last verification, marked, and proves nothing', () => {
  const shown = shownSession(session({ identityDamaged: true }), false);
  assert.equal(shown?.verified, true);
  assert.equal(shown?.identityDamaged, true);
  assert.equal(shown?.rechecking, true);
  // Message Keys keeps its state for display.
  assert.equal(messageKeysStatus(shown, backup), 'waiting');
  const fresh = freshSessionVerification(shown);
  assert.equal(fresh?.verified, undefined);
  assert.equal(fresh?.identityDamaged, false);
  assert.equal(recoveryNeed(fresh), undefined);
  assert.equal(messageKeysStatus(fresh, backup), undefined);
});

test('the backend reading the verification again shows the last read, marked', () => {
  const shown = shownSession(session({ verified: false, verificationChecking: true }), true);
  assert.equal(shown?.verified, false);
  assert.equal(shown?.rechecking, true);
  assert.equal(recoveryNeed(shown), 'verify');
  const fresh = freshSessionVerification(shown);
  assert.equal(fresh?.verified, undefined);
  assert.equal(recoveryNeed(fresh), undefined);
});

test('the backend keeps the identity flags current while it reads the verification', () => {
  const shown = shownSession(session({ verificationChecking: true, identityMissing: true }), true);
  assert.equal(freshSessionVerification(shown)?.identityMissing, true);
});

test('a read verification is shown and proven alike', () => {
  const shown = shownSession(session(), true);
  assert.equal(shown?.rechecking, false);
  assert.equal(freshSessionVerification(shown), shown);
  assert.equal(freshSessionVerification(undefined), undefined);
});

test('nothing read yet is unknown, shown and proven alike', () => {
  const shown = shownSession(session({ verified: undefined, verificationChecking: true }), true);
  assert.equal(shown?.verified, undefined);
  assert.equal(freshSessionVerification(shown)?.verified, undefined);
});
