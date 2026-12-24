import test from 'node:test';
import assert from 'node:assert/strict';
import type { AccountSummary } from '../../backend/protocol.gen';
import {
  dropLastingFailure,
  lastingFailures,
  subscribeLastingFailures,
  tellLastingFailure,
} from './lastingFailures';
import { watchSignIns } from './signIns';

const summary = (slot: string, account: string, signIn: string): AccountSummary =>
  ({ slot, account, phase: 'ready', signIn } as AccountSummary);
const words = () => lastingFailures().map(({ account, message }) => [account, message]);

test('a failure stays with the sign-in that asked, and goes with it', () => {
  const [ada, bram] = ['@ada:example.org', '@bram:example.org'];
  let accounts = [summary('s1', ada, 'one'), summary('s2', bram, 'two')];
  let notify = () => {};
  const stop = watchSignIns(
    () => accounts,
    (listener) => {
      notify = listener;
      return () => {};
    }
  );
  let heard = 0;
  const stopListening = subscribeLastingFailures(() => {
    heard += 1;
  });

  tellLastingFailure({ account: ada, signIn: 'one', key: 'picture', message: 'Too large' });
  tellLastingFailure({ account: bram, signIn: 'two', key: 'picture', message: 'No network' });
  // The same thing again takes the place of what was said of it.
  tellLastingFailure({ account: ada, signIn: 'one', key: 'picture', message: 'Not allowed' });
  assert.deepEqual(words(), [
    [bram, 'No network'],
    [ada, 'Not allowed'],
  ]);
  assert.equal(heard, 3);

  dropLastingFailure({ account: bram, signIn: 'two' }, 'another');
  assert.equal(heard, 3, 'nothing went');
  dropLastingFailure({ account: bram, signIn: 'two' }, 'picture');
  assert.deepEqual(words(), [[ada, 'Not allowed']]);

  // Signed in again as the same person: that is another sign-in.
  accounts = [summary('s3', ada, 'three'), accounts[1]];
  notify();
  assert.deepEqual(words(), []);
  tellLastingFailure({ account: ada, signIn: 'one', key: 'picture', message: 'Too late' });
  assert.deepEqual(words(), []);
  stopListening();
  stop();
});
