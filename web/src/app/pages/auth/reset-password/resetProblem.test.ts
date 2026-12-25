import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackendError } from '../../../../backend/client';
import { CanceledSignIn } from '../canceledSignIn';
import { doubtReset, resetIsDoubtful, resetWentThrough } from './doubtfulReset';
import { mayHaveChanged, resetProblem } from './resetProblem';

const answer = (errcode: string, status: number, message?: string, retryAfterMs?: number) =>
  new BackendError({
    code: 'matrix',
    message: message ?? '',
    matrix: { errcode, status, retryAfterMs },
  });
/** Before the new password went out, and after. */
const BEFORE = { sent: false, doubted: false };
const AFTER = { sent: true, doubted: false };
const refused = (...given: Parameters<typeof answer>) => resetProblem(answer(...given), AFTER);
const failed = (code: 'network' | 'timeout' | 'cancelled' | 'internal' | 'insecure') =>
  new BackendError({ code, message: 'No answer.' });

const UNKNOWN =
  'Dirac couldn’t confirm whether your password changed. Try signing in with your new password or reset it again.';

test('a limit is told with the time to wait, where the homeserver names one', () => {
  assert.deepEqual(refused('M_LIMIT_EXCEEDED', 429, 'Too Many Requests', 42_000), {
    words: 'Too many password reset attempts. Try again in 42 seconds.',
  });
  assert.deepEqual(refused('M_LIMIT_EXCEEDED', 429), {
    words: 'Too many password reset attempts. Try again later.',
  });
});

test('what is about a field is told there', () => {
  assert.deepEqual(refused('M_THREEPID_NOT_FOUND', 400, 'Email not found'), {
    field: 'email',
    words: 'No account on this homeserver uses this email address.',
  });
  ['M_THREEPID_DENIED', 'M_THREEPID_MEDIUM_NOT_SUPPORTED'].forEach((code) =>
    assert.equal(refused(code, 403)?.field, 'email', code)
  );
  assert.deepEqual(refused('M_WEAK_PASSWORD', 400, 'Add a digit.'), {
    field: 'password',
    words: 'Add a digit.',
  });
  assert.deepEqual(refused('M_PASSWORD_TOO_SHORT', 400), {
    field: 'password',
    words: 'Choose a longer password.',
  });
});

test('no internal code is ever told', () => {
  const said = [
    refused('M_FORBIDDEN', 403, 'M_FORBIDDEN'),
    refused('M_USER_DEACTIVATED', 403),
    refused('M_UNRECOGNIZED', 404, 'Unrecognized request'),
    refused('M_UNKNOWN', 400),
    refused('M_UNKNOWN', 400, 'M_UNKNOWN'),
    refused('ORG.EXAMPLE.ODD', 400, 'Email resets are off.'),
    refused('M_UNKNOWN', 404, 'the server returned an error: [404] <non-json bytes>'),
  ];
  assert.deepEqual(
    said.map((problem) => problem?.words),
    [
      'You can’t reset this account’s password by email.',
      'This account has been deactivated.',
      'You can’t reset this account’s password by email.',
      'Your password hasn’t changed. Try again.',
      'Your password hasn’t changed. Try again.',
      'Your password hasn’t changed. Email resets are off.',
      'Your password hasn’t changed. Try again.',
    ]
  );
});

test('an address that was not confirmed, or not read, is no address refused', () => {
  assert.deepEqual(refused('M_THREEPID_AUTH_FAILED', 401, 'No validated 3pid'), {
    words:
      'Couldn’t verify your email address. Open the link in the latest verification email or request a new link.',
  });
  assert.deepEqual(refused('M_BAD_JSON', 400, 'Missing param'), {
    field: 'email',
    words: 'Your homeserver couldn’t read the request. Check your email address and try again.',
  });
});

const GATEWAY = 'the server returned an error: [504] <non-json bytes>';

test('a password is said to be unchanged only where that is known', () => {
  [
    answer('M_UNKNOWN', 500, 'Internal server error'),
    answer('M_UNKNOWN', 504, GATEWAY),
    answer('M_THREEPID_NOT_FOUND', 502),
    failed('cancelled'),
    failed('internal'),
    new Error('x'),
  ].forEach((error) => {
    assert.deepEqual(resetProblem(error, AFTER), { words: UNKNOWN });
    assert.equal(mayHaveChanged(error, true), true);
  });
  // After an attempt of which nobody knows how it ended.
  const doubted = { sent: true, doubted: true };
  assert.deepEqual(resetProblem(answer('M_UNKNOWN', 400), doubted), {
    words: 'An earlier attempt may have changed your password.',
  });
  assert.deepEqual(resetProblem(answer('M_UNKNOWN', 400, 'Email resets are off.'), doubted), {
    words: 'An earlier attempt may have changed your password. Email resets are off.',
  });
});

test('nothing changed before the new password went out, whatever failed', () => {
  const said = 'An error was encountered when sending the email';
  assert.deepEqual(resetProblem(answer('M_UNKNOWN', 500, said), BEFORE), {
    words: `Your password hasn’t changed. ${said}`,
  });
  [answer('M_UNKNOWN', 504, GATEWAY), failed('cancelled'), failed('internal')].forEach((error) => {
    assert.deepEqual(resetProblem(error, BEFORE), {
      words: 'Your password hasn’t changed. Try again.',
    });
  });
  [answer('M_UNKNOWN', 504), failed('network'), failed('timeout'), new Error('x')].forEach(
    (error) => assert.equal(mayHaveChanged(error, false), false)
  );
});

test('what the homeserver refused, or never heard of, changed nothing', () => {
  [answer('M_UNKNOWN', 400), failed('insecure'), new CanceledSignIn()].forEach((error) =>
    assert.equal(mayHaveChanged(error, true), false)
  );
  [failed('network'), failed('timeout')].forEach((error) =>
    assert.equal(mayHaveChanged(error, true), true)
  );
});

test('a doubt is about one address at one homeserver, until a reset of it goes through', () => {
  doubtReset('https://Example.org', 'Robin@example.org');
  assert.equal(resetIsDoubtful('example.org', 'robin@Example.org'), true);
  assert.equal(resetIsDoubtful('example.org', 'wren@example.org'), false);
  assert.equal(resetIsDoubtful('other.example', 'robin@example.org'), false);
  resetWentThrough('example.org', 'wren@example.org');
  resetWentThrough('other.example', 'robin@example.org');
  assert.equal(resetIsDoubtful('example.org', 'robin@example.org'), true);
  resetWentThrough('example.org', 'robin@example.org');
  assert.equal(resetIsDoubtful('https://Example.org', 'Robin@example.org'), false);
});

test('a lost connection is told as it is, and only what the page gave up says nothing', () => {
  [BEFORE, AFTER].forEach((attempt) => {
    assert.deepEqual(resetProblem(failed('network'), attempt), { words: 'No answer.' });
    assert.equal(resetProblem(new CanceledSignIn(), attempt), undefined);
  });
});
