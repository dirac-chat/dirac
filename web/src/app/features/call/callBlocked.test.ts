import test from 'node:test';
import assert from 'node:assert/strict';
import { CallFacts, callBlocked } from './callBlocked';

const FREE: CallFacts = {
  offOnServer: false,
  offInSettings: false,
  webrtcMissing: false,
  canCall: true,
  inOtherCall: false,
  inOtherWindow: false,
  ongoing: false,
  livekit: true,
};

test('the first reason that applies is the one that is given', () => {
  const nothing: CallFacts = {
    offOnServer: true,
    offInSettings: true,
    webrtcMissing: true,
    canCall: false,
    inOtherCall: true,
    inOtherWindow: true,
    ongoing: false,
    livekit: undefined,
  };
  const given: (string | undefined)[] = [callBlocked(nothing)];
  const facts = { ...nothing };
  (
    [
      'offOnServer',
      'offInSettings',
      'webrtcMissing',
      'canCall',
      'inOtherCall',
      'inOtherWindow',
    ] as const
  ).forEach((name) => {
    facts[name] = FREE[name];
    given.push(callBlocked(facts));
  });
  given.push(callBlocked({ ...facts, livekit: false }), callBlocked({ ...facts, livekit: true }));
  assert.deepEqual(given, [
    'server',
    'settings',
    'engine',
    'permission',
    'busy',
    'elsewhere',
    'asking',
    'unsupported',
    undefined,
  ]);
});

test('a call others are in can be joined whatever is known of a call server', () => {
  [true, false, undefined].forEach((livekit) =>
    assert.equal(callBlocked({ ...FREE, ongoing: true, livekit }), undefined)
  );
  assert.equal(callBlocked({ ...FREE, ongoing: true, canCall: false }), 'permission');
});
