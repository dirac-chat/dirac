/* eslint-disable no-console */
import test from 'node:test';
import assert from 'node:assert/strict';
import loglevel from 'loglevel';
// Importing the SDK entry point creates its module-load child loggers
// (RoomStickyEvents) before configureSdkLogging runs, as in the app.
import 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import {
  MethodFactory,
  configureSdkLogging,
  isBenignSdkWarning,
  isSdkLogLevel,
  readSdkLogLevel,
  wrapMethodFactory,
} from './sdkLogging';

const BENIGN =
  'EventTimelineSet.addEventToTimeline: Ignoring event=$abc that does not belong in timeline=!r:x';

type Call = { method: string; args: unknown[]; self: unknown };

const recordingFactory = (calls: Call[]): MethodFactory =>
  function factory(this: unknown, methodName) {
    return function method(this: unknown, ...args: unknown[]) {
      calls.push({ method: methodName, args, self: this });
    };
  };

test('isSdkLogLevel accepts only the known level names', () => {
  ['trace', 'debug', 'info', 'warn', 'error', 'silent'].forEach((level) => {
    assert.equal(isSdkLogLevel(level), true, level);
  });
  assert.equal(isSdkLogLevel('verbose'), false);
  assert.equal(isSdkLogLevel('toString'), false);
  assert.equal(isSdkLogLevel(3), false);
  assert.equal(isSdkLogLevel(null), false);
});

test('readSdkLogLevel prefers a valid stored value and tolerates a broken storage', () => {
  const g = globalThis as { localStorage?: unknown };
  const original = g.localStorage;
  try {
    g.localStorage = { getItem: () => 'debug' };
    assert.equal(readSdkLogLevel('warn'), 'debug');
    g.localStorage = { getItem: () => 'bogus' };
    assert.equal(readSdkLogLevel('warn'), 'warn');
    g.localStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    assert.equal(readSdkLogLevel('info'), 'info');
    delete g.localStorage;
    assert.equal(readSdkLogLevel('error'), 'error');
  } finally {
    if (original === undefined) delete g.localStorage;
    else g.localStorage = original;
  }
});

test('isBenignSdkWarning matches the known SDK prefixes only', () => {
  assert.equal(isBenignSdkWarning([BENIGN]), true);
  assert.equal(
    isBenignSdkWarning([
      'EventTimelineSet:canContain event encountered which cannot be added to any timeline roomId=!r:x',
    ]),
    true
  );
  assert.equal(
    isBenignSdkWarning([
      'EventTimelineSet.insertEventIntoTimeline: Ignoring event=$abc that does not belong in timeline=!r:x',
    ]),
    true
  );
  assert.equal(
    isBenignSdkWarning([
      'WARN matrix_sdk_crypto::store: Received a megolm room key that we already have a better version of, discarding\n    index_comparison=Equal trust_level_comparison=Less\n    at /home/runner/.cargo/x/store/mod.rs:682:0',
    ]),
    true
  );
  assert.equal(isBenignSdkWarning(['WARN matrix_sdk_crypto::machine: Failed to decrypt']), false);
  assert.equal(isBenignSdkWarning(['Failed to decrypt']), false);
  assert.equal(isBenignSdkWarning([{ not: 'a string' }]), false);
  assert.equal(isBenignSdkWarning([]), false);
  // Only a genuine prefix counts; the text appearing later does not.
  assert.equal(isBenignSdkWarning([`x ${BENIGN}`]), false);
});

test('wrapMethodFactory silences methods below the level and drops benign warnings at warn', () => {
  const calls: Call[] = [];
  const wrapped = wrapMethodFactory(recordingFactory(calls), 'warn');
  const self = { prefix: 'p' };
  const debug = wrapped.call(self, 'debug', 1, 'matrix');
  const info = wrapped.call(self, 'info', 1, 'matrix');
  const warn = wrapped.call(self, 'warn', 1, 'matrix');
  const error = wrapped.call(self, 'error', 1, 'matrix');

  debug.call(self, 'd');
  info.call(self, 'i');
  warn.call(self, BENIGN);
  warn.call(self, 'real warning', 42);
  error.call(self, 'boom');

  assert.deepEqual(
    calls.map((c) => [c.method, c.args]),
    [
      ['warn', ['real warning', 42]],
      ['error', ['boom']],
    ]
  );
  // `this` (the logger, whose prefix the js-sdk factory reads) is preserved.
  assert.equal(calls[0].self, self);
});

test('wrapMethodFactory keeps benign warnings below the warn level', () => {
  const calls: Call[] = [];
  const wrapped = wrapMethodFactory(recordingFactory(calls), 'info');
  wrapped.call(null, 'warn', 1, 'matrix').call(null, BENIGN);
  wrapped.call(null, 'debug', 1, 'matrix').call(null, 'hidden');
  wrapped.call(null, 'info', 1, 'matrix').call(null, 'shown');
  assert.deepEqual(
    calls.map((c) => [c.method, c.args]),
    [
      ['warn', [BENIGN]],
      ['info', ['shown']],
    ]
  );
});

test('wrapMethodFactory at silent drops everything', () => {
  const calls: Call[] = [];
  const wrapped = wrapMethodFactory(recordingFactory(calls), 'silent');
  wrapped.call(null, 'error', 1, 'matrix').call(null, 'boom');
  assert.equal(calls.length, 0);
});

test('configureSdkLogging applies to the real js-sdk logger, pre-existing children and later ones', () => {
  const seen: string[] = [];
  const original = { info: console.info, warn: console.warn, error: console.error };
  console.info = (...args: unknown[]) => seen.push(`info:${String(args[args.length - 1])}`);
  console.warn = (...args: unknown[]) => seen.push(`warn:${String(args[args.length - 1])}`);
  console.error = (...args: unknown[]) => seen.push(`error:${String(args[args.length - 1])}`);
  // Created by the SDK at module load, i.e. before configureSdkLogging.
  const sticky = loglevel.getLogger('matrix-RoomStickyEvents');
  assert.ok(
    Object.keys(loglevel.getLoggers()).includes('matrix-RoomStickyEvents'),
    'the SDK still creates this child at module load; update the test if it moved'
  );
  // A logger outside the js-sdk namespace must be left alone.
  const foreign = loglevel.getLogger('dirac-test-foreign');
  foreign.setLevel('debug');
  try {
    configureSdkLogging('warn');
    logger.info('root-info');
    logger.warn(BENIGN);
    logger.warn('root-warn');
    sticky.info('sticky-info');
    sticky.warn(BENIGN);
    sticky.warn('sticky-warn');
    const child = logger.getChild(`test-${Date.now()}`);
    child.info('child-info');
    child.warn(BENIGN);
    child.warn('child-warn');
    child.error('child-error');
    foreign.info('foreign-info');
    assert.deepEqual(seen, [
      'warn:root-warn',
      'warn:sticky-warn',
      'warn:child-warn',
      'error:child-error',
      'info:foreign-info',
    ]);

    // Re-configuring wraps the original factory, not the previous wrapper, and
    // reaches children created in between.
    seen.length = 0;
    configureSdkLogging('info');
    logger.info('root-info-2');
    sticky.info('sticky-info-2');
    child.info('child-info-2');
    assert.deepEqual(seen, ['info:root-info-2', 'info:sticky-info-2', 'info:child-info-2']);
  } finally {
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
    configureSdkLogging('debug');
  }
});
