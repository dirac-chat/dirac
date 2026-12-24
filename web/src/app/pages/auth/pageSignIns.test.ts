import test from 'node:test';
import assert from 'node:assert/strict';
import {
  announceSignIn,
  signInAnswered,
  signInOver,
  signInReplaced,
  signInsBefore,
  signInsSent,
  turnOf,
} from './pageSignIns';

/** What a promise came to so far. */
const soFar = async <T>(promise: Promise<T>): Promise<T | 'waits'> => {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  return Promise.race([promise, Promise.resolve('waits' as const)]);
};

const none = () => signInsSent().forEach(signInOver);

test('an account opens once no sign-in sent after it is under way', async () => {
  none();
  const first = announceSignIn();
  signInAnswered(first, '@robin:example.org');
  const second = announceSignIn();
  const third = announceSignIn();
  assert.deepEqual(signInsBefore(third), [first, second]);
  const opens = turnOf('@robin:example.org').comes();
  assert.equal(await soFar(opens), 'waits');
  signInOver(second);
  assert.equal(await soFar(opens), 'waits');
  signInOver(third);
  assert.equal(await soFar(opens), true);
});

test('one that was given up for a later one does not open', async () => {
  none();
  const first = announceSignIn();
  signInAnswered(first, '@robin:example.org');
  const second = announceSignIn();
  const opens = turnOf('@robin:example.org').comes();
  signInAnswered(second, '@wren:example.org');
  signInReplaced(first);
  assert.equal(await soFar(opens), false);
  assert.equal(await turnOf('@wren:example.org').comes(), true);
  // Nor for a form that waits for it from now on.
  assert.equal(await turnOf('@robin:example.org').comes(), false);
});

test('an account is opened once, whoever waits for it', async () => {
  none();
  signInAnswered(announceSignIn(), '@robin:example.org');
  const form = turnOf('@robin:example.org');
  const frame = turnOf('@robin:example.org');
  assert.deepEqual([form.take(), frame.take(), form.take()], [true, false, false]);
});

test('an account no page signed in opens at once', async () => {
  none();
  announceSignIn();
  assert.equal(await turnOf('@robin:example.org').comes(), true);
});
