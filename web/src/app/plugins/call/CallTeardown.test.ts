import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { CallTeardown, HANGUP_TEARDOWN_FALLBACK_MS } from './CallTeardown';

const withTimers = (run: () => void) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    run();
  } finally {
    mock.timers.reset();
  }
};

test('a hangup alone does not tear down until the fallback expires', () =>
  withTimers(() => {
    let torn = 0;
    const teardown = new CallTeardown(() => {
      torn += 1;
    });
    teardown.onHangup();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS - 1);
    assert.equal(torn, 0);
    // Repeated hangups (widget + host) do not extend or duplicate the fallback.
    teardown.onHangup();
    mock.timers.tick(1);
    assert.equal(torn, 1);
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS);
    assert.equal(torn, 1);
  }));

test('close tears down immediately and cancels the fallback', () =>
  withTimers(() => {
    let torn = 0;
    const teardown = new CallTeardown(() => {
      torn += 1;
    });
    teardown.onHangup();
    mock.timers.tick(500);
    teardown.onClose();
    assert.equal(torn, 1);
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS);
    teardown.onClose();
    assert.equal(torn, 1);
  }));

test('close without a hangup (error screen) tears down', () =>
  withTimers(() => {
    let torn = 0;
    new CallTeardown(() => {
      torn += 1;
    }).onClose();
    assert.equal(torn, 1);
  }));

test('nothing fires once the embed is disposed', () =>
  withTimers(() => {
    let torn = 0;
    const teardown = new CallTeardown(() => {
      torn += 1;
    });
    teardown.onHangup();
    teardown.dispose();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS);
    teardown.onClose();
    assert.equal(torn, 0);
  }));

test('joining again cancels a pending hangup fallback', () =>
  withTimers(() => {
    let torn = 0;
    const teardown = new CallTeardown(() => {
      torn += 1;
    });
    teardown.onHangup();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS - 1);
    teardown.onJoin();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS * 2);
    assert.equal(torn, 0);
    // A later hangup arms a fresh fallback.
    teardown.onHangup();
    mock.timers.tick(HANGUP_TEARDOWN_FALLBACK_MS);
    assert.equal(torn, 1);
  }));
