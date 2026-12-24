import assert from 'node:assert/strict';
import test from 'node:test';
import { keysNotSavedText, logoutLoss } from './logoutLoss';

const saved = { waiting: 0, uploadFailed: false, backupAvailable: true };

test('nothing is lost once recovery is set up and the backup holds every key', () => {
  assert.equal(logoutLoss({ recovery: 'enabled' }, saved, false), undefined);
});

test('what is not known yet is not told as a loss', () => {
  assert.equal(logoutLoss(undefined, undefined, undefined), undefined);
  assert.equal(logoutLoss({ recovery: 'unknown' }, saved, false), undefined);
  assert.equal(logoutLoss({ recovery: 'enabled' }, undefined, undefined), undefined);
  assert.equal(
    logoutLoss({ recovery: 'enabled' }, { waiting: 0, uploadFailed: false }, undefined),
    undefined
  );
});

test('keys that did not reach the backup go with the device', () => {
  const session = { recovery: 'enabled' } as const;
  assert.equal(logoutLoss(session, { ...saved, uploadFailed: true }, false), 'keysNotSaved');
  assert.equal(logoutLoss(session, { ...saved, waiting: 120 }, false), 'keysNotSaved');
});

test('the keys that are left are counted, if their number is known', () => {
  assert.match(keysNotSavedText(1), /^1 key of your encrypted messages has not reached/);
  assert.match(keysNotSavedText(12), /^12 keys of your encrypted messages have not reached/);
  assert.match(keysNotSavedText(0), /^Some keys of your encrypted messages have not reached/);
});

test('without a message backup every key goes with the device', () => {
  const session = { recovery: 'enabled' } as const;
  assert.equal(logoutLoss(session, saved, true), 'backupOff');
  assert.equal(logoutLoss(session, { ...saved, backupAvailable: false }, false), 'backupOff');
});

test('recovery comes first: without it nothing opens the backup', () => {
  const failing = { ...saved, uploadFailed: true };
  assert.equal(logoutLoss({ recovery: 'incomplete' }, failing, false), 'unverified');
  assert.equal(logoutLoss({ recovery: 'disabled' }, failing, true), 'noRecovery');
});
