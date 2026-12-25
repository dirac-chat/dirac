import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  CALL_MAX_ATTEMPTS,
  CALL_RETRY_DELAYS_MS,
  CallAttempt,
  CallRetry,
  getCallAttemptMessage,
} from './CallRetry';

type Params = { room: { roomId: string } };

const ROOM = { room: { roomId: '!a:test' } };
const OTHER_ROOM = { room: { roomId: '!b:test' } };

type WarnMock = { mock: { calls: { arguments: unknown[] }[] } };

const withTimers = async (run: (warn: WarnMock) => void | Promise<void>) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warn = mock.method(console, 'warn', () => undefined);
  try {
    await run(warn);
  } finally {
    warn.mock.restore();
    mock.timers.reset();
  }
};

const setup = () => {
  const launched: Params[] = [];
  const states: (CallAttempt | undefined)[] = [];
  const retry = new CallRetry<Params>(
    (params) => {
      launched.push(params);
    },
    (attempt) => {
      states.push(attempt);
    }
  );
  return { retry, launched, states };
};

test('three attempts in all, retried after 1 s and then 3 s', () =>
  withTimers(() => {
    assert.equal(CALL_MAX_ATTEMPTS, 3);
    const { retry, launched } = setup();
    retry.start(ROOM);
    assert.equal(launched.length, 1);
    assert.deepEqual(retry.attempt, {
      roomId: '!a:test',
      attempt: 1,
      maxAttempts: 3,
      phase: 'connecting',
    });

    retry.failed('!a:test', false, 'Failed to get OpenID token');
    assert.equal(retry.attempt?.phase, 'retrying');
    assert.equal(retry.attempt?.attempt, 1);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[0] - 1);
    assert.equal(launched.length, 1);
    mock.timers.tick(1);
    assert.equal(launched.length, 2);
    assert.equal(retry.attempt?.attempt, 2);
    assert.equal(retry.attempt?.phase, 'retrying');

    retry.failed('!a:test', false, 'Failed to get OpenID token');
    mock.timers.tick(CALL_RETRY_DELAYS_MS[1] - 1);
    assert.equal(launched.length, 2);
    mock.timers.tick(1);
    assert.equal(launched.length, 3);
    assert.equal(retry.attempt?.attempt, 3);

    retry.failed('!a:test', false, 'Failed to get OpenID token');
    mock.timers.tick(60_000);
    assert.equal(launched.length, 3);
    assert.deepEqual(retry.attempt, {
      roomId: '!a:test',
      attempt: 3,
      maxAttempts: 3,
      phase: 'failed',
      lastErrorTitle: 'Failed to get OpenID token',
    });
    assert.equal(
      getCallAttemptMessage(retry.attempt),
      'Call failed after 3 attempts: Failed to get OpenID token'
    );
  }));

test('each automatic retry is logged', () =>
  withTimers((warn) => {
    const { retry } = setup();
    retry.start(ROOM);
    retry.failed('!a:test', false, 'Timed out');
    assert.equal(warn.mock.calls.length, 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /attempt 1 of 3.*Timed out/);
  }));

test('only failures before connecting are retried', () =>
  withTimers(() => {
    const { retry, launched } = setup();
    retry.start(ROOM);
    retry.connected('!a:test');
    assert.equal(retry.attempt?.phase, 'connected');

    retry.failed('!a:test', true, 'Connection lost');
    retry.failed('!a:test', false, 'Connection lost');
    mock.timers.tick(60_000);
    assert.equal(launched.length, 1);
    assert.equal(retry.attempt?.phase, 'connected');

    // Nor is an attempt that reports having connected when it fails.
    const other = setup();
    other.retry.start(ROOM);
    other.retry.failed('!a:test', true);
    mock.timers.tick(60_000);
    assert.equal(other.launched.length, 1);
  }));

test('a failure is handled once per attempt (no retry storms)', () =>
  withTimers(() => {
    const { retry, launched } = setup();
    retry.start(ROOM);
    retry.failed('!a:test', false);
    retry.failed('!a:test', false);
    retry.failed('!a:test', false);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[0]);
    assert.equal(launched.length, 2);
    assert.equal(retry.attempt?.attempt, 2);
  }));

test('a manual retry or a new call starts a fresh set of attempts', () =>
  withTimers(() => {
    const { retry, launched } = setup();
    retry.start(ROOM);
    retry.failed('!a:test', false);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[0]);
    retry.failed('!a:test', false);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[1]);
    retry.failed('!a:test', false);
    assert.equal(retry.attempt?.phase, 'failed');

    retry.retry();
    assert.equal(launched.length, 4);
    assert.deepEqual(launched[3], ROOM);
    assert.equal(retry.attempt?.attempt, 1);
    assert.equal(retry.attempt?.phase, 'connecting');

    // A new call elsewhere cancels the pending retry of this one.
    retry.failed('!a:test', false);
    retry.start(OTHER_ROOM);
    mock.timers.tick(60_000);
    assert.deepEqual(
      launched.map((p) => p.room.roomId),
      ['!a:test', '!a:test', '!a:test', '!a:test', '!b:test']
    );
    assert.equal(retry.attempt?.roomId, '!b:test');
    assert.equal(retry.attempt?.attempt, 1);
    // A late failure of the old room's embed is ignored.
    retry.failed('!a:test', false);
    assert.equal(retry.attempt?.phase, 'connecting');
  }));

test('the next attempts start as the user left the failed one', () =>
  withTimers(() => {
    const { retry, launched } = setup();
    const muted = { ...ROOM, pref: 'muted' };
    retry.start(ROOM);
    retry.failed('!a:test', false, undefined, () => muted);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[0]);
    assert.deepEqual(launched[1], muted);

    // Nothing was changed since: the last choice stays, also for the user's own retry.
    retry.failed('!a:test', false);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[1]);
    retry.failed('!a:test', false);
    retry.retry();
    assert.deepEqual(launched.slice(2), [muted, muted]);

    // A failure that is not this call's changes nothing.
    retry.failed('!b:test', false, undefined, () => ROOM);
    retry.failed('!a:test', false);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[0]);
    assert.deepEqual(launched[4], muted);
  }));

test('what is changed until the next attempt starts counts for it', () =>
  withTimers(() => {
    const { retry, launched } = setup();
    let pref = 'heard';
    retry.start(ROOM);
    retry.failed('!a:test', false, undefined, (params) => ({ ...params, pref }));
    pref = 'muted';
    mock.timers.tick(CALL_RETRY_DELAYS_MS[0]);
    assert.deepEqual(launched[1], { ...ROOM, pref: 'muted' });
  }));

test('cancel stops pending retries and clears the state', () =>
  withTimers(() => {
    const { retry, launched, states } = setup();
    retry.start(ROOM);
    retry.failed('!a:test', false);
    retry.cancel();
    assert.equal(retry.attempt, undefined);
    assert.equal(states[states.length - 1], undefined);
    mock.timers.tick(60_000);
    assert.equal(launched.length, 1);
    // Nothing left to retry manually either.
    retry.retry();
    assert.equal(launched.length, 1);
  }));

test('a launch that throws on a retry ends in the failed state', () =>
  withTimers(() => {
    let calls = 0;
    const retry = new CallRetry<Params>(
      () => {
        calls += 1;
        if (calls > 1) throw new Error('Calls are turned off in Settings, under Desktop App.');
      },
      () => undefined
    );
    retry.start(ROOM);
    retry.failed('!a:test', false);
    mock.timers.tick(CALL_RETRY_DELAYS_MS[0]);
    assert.equal(retry.attempt?.phase, 'failed');
    assert.equal(
      retry.attempt?.lastErrorTitle,
      'Calls are turned off in Settings, under Desktop App.'
    );
  }));

test('status messages', () => {
  const base = { roomId: '!a:test', attempt: 2, maxAttempts: 3 };
  assert.equal(
    getCallAttemptMessage({ ...base, phase: 'retrying' }),
    "Couldn't connect — retrying (attempt 2 of 3)…"
  );
  assert.equal(getCallAttemptMessage({ ...base, phase: 'failed' }), 'Call failed after 3 attempts');
  assert.equal(getCallAttemptMessage({ ...base, phase: 'connecting' }), undefined);
  assert.equal(getCallAttemptMessage({ ...base, phase: 'connected' }), undefined);
  assert.equal(getCallAttemptMessage(undefined), undefined);
});

test('a Reconnect starts the call again in a new embed, with what the update gives', () => {
  type WithPref = Params & { pref?: string; answering?: string };
  const launched: WithPref[] = [];
  const retry = new CallRetry<WithPref>(
    (params) => launched.push(params),
    () => undefined
  );
  retry.start({ ...ROOM, pref: 'voice', answering: 'ring' });
  retry.retry((params) => ({ ...params, pref: 'video, muted' }));
  assert.deepEqual(launched, [
    { ...ROOM, pref: 'voice', answering: 'ring' },
    { ...ROOM, pref: 'video, muted', answering: 'ring' },
  ]);
  retry.cancel();
  retry.retry();
  assert.equal(launched.length, 2, 'nothing to reconnect once the call is over');
});
