import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  CallTeardown,
  CLOSE_GRACE_MS,
  HANGUP_TEARDOWN_FALLBACK_MS,
  JOIN_TIMEOUT_MS,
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

    mock.timers.tick(JOIN_TIMEOUT_MS + HANGUP_TEARDOWN_FALLBACK_MS);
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
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS * 2);
    assert.equal(counts.torn, 0);

    // Until EC's own Close button.
    teardown.onClose();
    assert.equal(counts.torn, 1);
  }));

test('giving up always-on-screen without a close is a failure (pre-join error)', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.start();

    teardown.onAlwaysOnScreenOff();
    mock.timers.tick(CLOSE_GRACE_MS);
    assert.equal(teardown.error, 'failed');

    // No further (timeout) change once failed.
    mock.timers.tick(JOIN_TIMEOUT_MS);
    assert.equal(teardown.error, 'failed');
    assert.equal(counts.errorChanges, 1);
    assert.equal(counts.torn, 0);
  }));

test('never joining times out', () =>
  withTimers(() => {
    const { teardown } = setup();
    teardown.start();
    mock.timers.tick(JOIN_TIMEOUT_MS - 1);
    assert.equal(teardown.error, undefined);
    mock.timers.tick(1);
    assert.equal(teardown.error, 'timeout');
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
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS - 1);
    // Repeated requests do not extend or duplicate the fallback.
    teardown.onHangupRequested();
    assert.equal(counts.torn, 0);
    mock.timers.tick(1);
    assert.equal(counts.torn, 1);
    assert.equal(teardown.error, undefined);
  }));

test('joining again cancels a pending hangup fallback', () =>
  withTimers(() => {
    const { teardown, counts } = setup();
    teardown.onHangupRequested();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS - 1);
    teardown.onJoin();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS * 2);
    assert.equal(counts.torn, 0);
    // A later hangup arms a fresh fallback.
    teardown.onHangupRequested();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS);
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
    mock.timers.tick(JOIN_TIMEOUT_MS + HANGUP_TEARDOWN_FALLBACK_MS);
    teardown.onClose();
    assert.equal(counts.torn, 0);
    assert.equal(counts.errorChanges, 0);
    assert.equal(teardown.error, undefined);
  }));
