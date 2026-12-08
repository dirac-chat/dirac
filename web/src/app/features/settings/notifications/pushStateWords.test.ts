import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pushStateWords } from './pushStateWords';

test('a set pusher says that messages, not invitations, come while Dirac is closed', () => {
  assert.deepEqual(pushStateWords('set'), {
    text: 'Messages arrive also while Dirac is closed. Invitations show once Dirac is open.',
    problem: false,
  });
});

test('a refused device is tried again while Dirac runs, not only at its next start', () => {
  const { text, problem } = pushStateWords('failed', 'HTTP 400 M_INVALID_PARAM');
  assert.equal(
    text,
    'Arrive only while Dirac runs: the homeserver did not take this device (HTTP 400 M_INVALID_PARAM). Dirac keeps trying.'
  );
  assert.equal(problem, true);
  assert.equal(
    pushStateWords('failed').text,
    'Arrive only while Dirac runs: the homeserver did not take this device. Dirac keeps trying.'
  );
});

test('the rows for a device without push and one being set up stay', () => {
  assert.equal(
    pushStateWords('noToken').text,
    'Arrive only while Dirac runs: this device has no push service.'
  );
  assert.equal(pushStateWords('setting').text, 'Setting up notifications while Dirac is closed…');
});
