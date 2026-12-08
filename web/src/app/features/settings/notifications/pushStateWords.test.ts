import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pushStateWords } from './pushStateWords';

test('a set pusher says that messages, not invitations, come while Dirac is closed', () => {
  assert.deepEqual(pushStateWords('set'), {
    text: 'Messages arrive also while Dirac is closed. Invitations show once Dirac is open.',
    problem: false,
  });
});

test('a device the homeserver could not reach is tried again while Dirac runs', () => {
  const unreachable = { code: 'network' as const, message: 'setting the pusher: Network' };
  assert.deepEqual(pushStateWords('failed', unreachable), {
    text: 'Arrive only while Dirac runs: the homeserver did not take this device (setting the pusher: Network). Dirac keeps trying.',
    problem: true,
  });
  const busy = {
    code: 'matrix' as const,
    message: 'setting the pusher: HTTP 503 M_UNKNOWN',
    matrix: { errcode: 'M_UNKNOWN', status: 503 },
  };
  assert.match(pushStateWords('failed', busy).text, /Dirac keeps trying\.$/);
});

test('a device the homeserver refused is tried again at the next start, not before', () => {
  const refused = {
    code: 'matrix' as const,
    message: 'setting the pusher: HTTP 400 M_INVALID_PARAM',
    matrix: { errcode: 'M_INVALID_PARAM', status: 400 },
  };
  assert.equal(
    pushStateWords('failed', refused).text,
    'Arrive only while Dirac runs: the homeserver did not take this device (setting the pusher: HTTP 400 M_INVALID_PARAM). Dirac tries again at its next start.'
  );
  assert.equal(
    pushStateWords('failed').text,
    'Arrive only while Dirac runs: the homeserver did not take this device. Dirac tries again at its next start.'
  );
});

test('the rows for a device without push and one being set up stay', () => {
  assert.equal(
    pushStateWords('noToken').text,
    'Arrive only while Dirac runs: this device has no push service.'
  );
  assert.equal(pushStateWords('setting').text, 'Setting up notifications while Dirac is closed…');
});
