import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  CallTeardown,
  CLOSE_GRACE_MS,
  HANGUP_DEADLINE_MS,
  CONNECT_TIMEOUT_MS,
} from './CallTeardown';

const withTimers = (run: () => void) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    run();
  } finally {
    mock.timers.reset();
  }
};

const setup = () => {
  const counts = { torn: 0, errorChanges: 0 };
  const teardown = new CallTeardown(
    () => {
      counts.torn += 1;
    },
    () => {
      counts.errorChanges += 1;
    }
  );
  return { teardown, counts };
};

test('a normal leave: hangup, then close within the grace period', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();

    teardown.onHangup();
    mock.timers.tick(1_200); // leave sound
    teardown.onAlwaysOnScreenOff();
    teardown.onClose();
    assert.equal(counts.torn, 1);
    assert.equal(teardown.error, undefined);

    mock.timers.tick(CONNECT_TIMEOUT_MS + HANGUP_DEADLINE_MS);
    assert.equal(counts.torn, 1);
    assert.equal(counts.errorChanges, 0);
  }));

test('a hangup without a close is a failure, and nothing tears the embed down', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();

    teardown.onHangup();
    mock.timers.tick(CLOSE_GRACE_MS - 1);
    assert.equal(teardown.error, undefined);
    mock.timers.tick(1);
    assert.equal(teardown.error, 'failed');
    assert.equal(counts.errorChanges, 1);

    // The hangup fallback was cancelled: EC's error page stays up.
    mock.timers.tick(HANGUP_DEADLINE_MS * 2);
    assert.equal(counts.torn, 0);

    // Until EC's own Close button.
    teardown.onClose();
    assert.equal(counts.torn, 1);
  }));

test('before connecting, giving up always-on-screen is an immediate failure', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    // EC reports the join before authenticating with the SFU.
    teardown.onJoin();

    teardown.onAlwaysOnScreenOff();
    assert.equal(teardown.error, 'failed');
    assert.equal(counts.errorChanges, 1);

    // No further (timeout) change once failed, and nothing tears it down.
    mock.timers.tick(CONNECT_TIMEOUT_MS);
    assert.equal(teardown.error, 'failed');
    assert.equal(counts.errorChanges, 1);
    assert.equal(counts.torn, 0);
  }));

test('once connected, giving up always-on-screen waits for the close as before', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();
    teardown.onConnected();

    teardown.onAlwaysOnScreenOff();
    mock.timers.tick(CLOSE_GRACE_MS - 1);
    assert.equal(teardown.error, undefined);
    teardown.onClose();
    assert.equal(counts.torn, 1);

    const other = setup();
    other.teardown.onConnected();
    other.teardown.onAlwaysOnScreenOff();
    mock.timers.tick(CLOSE_GRACE_MS);
    assert.equal(other.teardown.error, 'failed');
  }));

test('before connecting, leaving after our hangup is not a failure', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onHangupRequested();
    teardown.onAlwaysOnScreenOff();
    assert.equal(teardown.error, undefined);
    teardown.onClose();
    assert.equal(counts.torn, 1);
  }));

test('never connecting times out, even though EC reported the join', () =>
  withTimers(() => {
    const { teardown } = setup();
    teardown.start();
    teardown.onJoin();
    mock.timers.tick(CONNECT_TIMEOUT_MS - 1);
    assert.equal(teardown.error, undefined);
    mock.timers.tick(1);
    assert.equal(teardown.error, 'timeout');
  }));

test('connecting cancels the connect timeout', () =>
  withTimers(() => {
    const { teardown } = setup();
    teardown.start();
    teardown.onJoin();
    teardown.onConnected();
    mock.timers.tick(CONNECT_TIMEOUT_MS * 2);
    assert.equal(teardown.error, undefined);
  }));

test('joining (e.g. EC Reconnect) clears the error', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();
    teardown.onHangup();
    mock.timers.tick(CLOSE_GRACE_MS);
    assert.equal(teardown.error, 'failed');

    teardown.onJoin();
    assert.equal(teardown.error, undefined);
    assert.equal(counts.errorChanges, 2);

    // And a later normal leave works as usual.
    teardown.onHangup();
    teardown.onClose();
    assert.equal(counts.torn, 1);
  }));

test('a hangup we asked for tears down after the fallback if EC never answers', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();

    teardown.onHangupRequested();
    mock.timers.tick(HANGUP_DEADLINE_MS - 1);
    // Repeated requests do not extend or duplicate the fallback.
    teardown.onHangupRequested();
    assert.equal(counts.torn, 0);
    mock.timers.tick(1);
    assert.equal(counts.torn, 1);
    assert.equal(teardown.error, undefined);
  }));

test("the user's Hang Up removes the frame at the deadline, whatever EC does meanwhile", () =>
  withTimers(() => {
    // EC errors after the Hang Up: no error shows (so nothing retries), and the deadline
    // holds.
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();
    teardown.onConnected();
    teardown.onHangupRequested();
    teardown.onAlwaysOnScreenOff();
    teardown.onHangup();
    mock.timers.tick(CLOSE_GRACE_MS - 1);
    assert.equal(counts.torn, 0);
    mock.timers.tick(1);
    assert.equal(counts.torn, 1, 'at 4 s');
    assert.equal(teardown.error, undefined);
    assert.equal(counts.errorChanges, 0);
    // Joining again (EC's Reconnect) does not cancel it either.
    const other = setup();
    other.teardown.onHangupRequested();
    mock.timers.tick(HANGUP_DEADLINE_MS - 1);
    other.teardown.onJoin();
    mock.timers.tick(1);
    assert.equal(other.counts.torn, 1);
    // Never connecting after the Hang Up is no error either.
    const silent = setup();
    silent.teardown.start();
    silent.teardown.onHangupRequested();
    mock.timers.tick(HANGUP_DEADLINE_MS + CONNECT_TIMEOUT_MS);
    assert.equal(silent.counts.torn, 1);
    assert.equal(silent.counts.errorChanges, 0);
  }));

test('a Hang Up while EC shows its error page starts the deadline too', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();
    teardown.onHangup();
    mock.timers.tick(CLOSE_GRACE_MS);
    assert.equal(teardown.error, 'failed');
    teardown.onHangupRequested();
    mock.timers.tick(HANGUP_DEADLINE_MS);
    assert.equal(counts.torn, 1);
  }));

test('after a Hang Up an error that comes before the deadline neither shows nor stops it', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    mock.timers.tick(CONNECT_TIMEOUT_MS - 1);
    teardown.onHangupRequested();
    // The connect timeout runs out right after the Hang Up.
    mock.timers.tick(1);
    assert.equal(teardown.error, undefined);
    assert.equal(counts.errorChanges, 0);
    mock.timers.tick(HANGUP_DEADLINE_MS - 1);
    assert.equal(counts.torn, 1, 'the deadline still holds');
  }));

test('a join after a Hang Up on the error page changes nothing', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onJoin();
    teardown.onHangup();
    mock.timers.tick(CLOSE_GRACE_MS);
    assert.equal(teardown.error, 'failed');
    const changes = counts.errorChanges;
    teardown.onHangupRequested();
    teardown.onJoin();
    assert.equal(teardown.error, 'failed', 'the join did not clear it');
    assert.equal(counts.errorChanges, changes);
    mock.timers.tick(HANGUP_DEADLINE_MS);
    assert.equal(counts.torn, 1);
  }));

test('close without a hangup (error screen) tears down', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.onClose();
    teardown.onClose();
    assert.equal(counts.torn, 1);
  }));

test('nothing fires once the embed is disposed', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();
    teardown.onHangup();
    teardown.onHangupRequested();
    teardown.dispose();
    mock.timers.tick(CONNECT_TIMEOUT_MS + HANGUP_DEADLINE_MS);
    teardown.onClose();
    assert.equal(counts.torn, 0);
    assert.equal(counts.errorChanges, 0);
    assert.equal(teardown.error, undefined);
  }));
