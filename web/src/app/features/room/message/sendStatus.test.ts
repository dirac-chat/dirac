import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventItem, SendFailure, SendWaitReason } from '../../../../backend/protocol.gen';
import { canResend, failedText, notSentYetText, sendingText, UnsentState } from './sendStatus';

const SINCE = Date.UTC(2026, 0, 5, 12, 0, 0);
const REASONS: SendWaitReason[] = [
  { t: 'refused' },
  { t: 'noAnswer' },
  { t: 'noConnection' },
  { t: 'status', code: 502 },
  { t: 'storage' },
  { t: 'encryptionCheck' },
  { t: 'encryption' },
  { t: 'earlier' },
  { t: 'unknown' },
];
const STATES: UnsentState[] = REASONS.flatMap((reason): UnsentState[] => [
  { t: 'waiting', since: SINCE, reason, until: SINCE + 60_000, forHomeserver: false },
  { t: 'waiting', since: SINCE, reason, until: SINCE + 60_000, forHomeserver: true },
  { t: 'waiting', since: SINCE, reason, forHomeserver: false },
  { t: 'retrying', since: SINCE, reason },
]);
const PENDING: UnsentState = { t: 'pending', since: SINCE };
const isBlocked = (state: UnsentState) => state.t === 'waiting' && state.reason.t === 'earlier';
const options = { late: false, shown: false, uploading: false, zone: 'UTC' };

test('a message Dirac sends by itself only says "Sending…" at first', () => {
  STATES.filter((state) => !isBlocked(state)).forEach((state) =>
    assert.equal(sendingText(state, options), 'Sending…')
  );
  assert.equal(sendingText(PENDING, options), undefined);
  // Said once, it stays between two tries.
  assert.equal(sendingText(PENDING, { ...options, shown: true }), 'Sending…');
});

test('behind a message that failed it says at once what it waits for', () => {
  const blocked = STATES.filter(isBlocked);
  assert.equal(blocked.length, 3);
  blocked.forEach((state) =>
    assert.match(sendingText(state, options) ?? '', /^Sending… Not sent yet: an earlier message/)
  );
});

test('later it says why, always from the same words, and never as a failure', () => {
  const late = { ...options, late: true };
  [...STATES, PENDING].forEach((state) => {
    const text = sendingText(state, late);
    assert.match(text ?? '', /^Sending… Not sent yet/);
    assert.doesNotMatch(text ?? '', /fail/i);
  });
  assert.equal(
    notSentYetText(
      {
        t: 'waiting',
        since: SINCE,
        reason: { t: 'encryptionCheck' },
        until: SINCE + 60_000,
        forHomeserver: false,
      },
      'UTC'
    ).replace(/ at .*/, ''),
    'Sending… Not sent yet: your homeserver could not say whether this room is encrypted. Trying again'
  );
});

test('an upload keeps to its bar, and says why only when it is late and not moving', () => {
  const uploading = { ...options, uploading: true };
  STATES.forEach((state) => {
    assert.equal(sendingText(state, uploading), undefined);
    assert.match(sendingText(state, { ...uploading, late: true }) ?? '', /^Sending… Not sent yet/);
  });
  const moving: UnsentState = { ...PENDING, progress: { current: 1, total: 4 } };
  assert.equal(sendingText(moving, { ...uploading, late: true }), undefined);
});

test('a message Dirac gave up on says that it failed, why, and what to do', () => {
  const reasons: SendFailure[] = [
    { t: 'tooLarge' },
    { t: 'forbidden' },
    { t: 'signedOut' },
    { t: 'encryptionRefused' },
    { t: 'reattach' },
    { t: 'fileMissing' },
    { t: 'tooOld' },
    { t: 'refused', code: 400 },
    { t: 'other' },
  ];
  const texts = reasons.map((reason) => failedText(reason));
  texts.forEach((text, index) => {
    // A file that went up unencrypted is told before that the message failed.
    if (reasons[index].t === 'reattach') {
      assert.match(text, /^The file was uploaded without encryption\. .*the message wasn’t sent\./);
    } else assert.match(text, /^Failed to send: .+/);
  });
  assert.equal(new Set(texts).size, texts.length);
  // The end of a poll is taken back, not deleted.
  assert.doesNotMatch(failedText({ t: 'other' }, 'cancel'), /delete/);
  // An edit of a message that was sent is, too.
  const edits: SendFailure[] = [{ t: 'tooLarge' }, { t: 'forbidden' }, { t: 'tooOld' }];
  edits.forEach((reason) => {
    const text = failedText(reason, 'cancel', true);
    assert.match(text, /^Failed to send your edit: .+/);
    assert.doesNotMatch(text, /delete/i);
  });
});

test('a message held for a replaced identity is not simply sent again', () => {
  const failed = (reason: SendFailure) =>
    ({ sendState: { t: 'failed', reason, error: '' } } as unknown as EventItem);
  assert.equal(canResend(failed({ t: 'other' })), true);
  assert.equal(canResend(failed({ t: 'identityReplaced', userIds: ['@dov:example.org'] })), false);
  assert.equal(canResend({ sendState: { t: 'sent' } } as unknown as EventItem), false);
});
