import test from 'node:test';
import assert from 'node:assert/strict';
import { CALL_BLOCK_HINT, CallFacts, addressLine, callBlocked, roomLine } from './callBlocked';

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

/** The first words of what a voice room says. */
const says = (facts: Partial<CallFacts>, refused?: Parameters<typeof roomLine>[1]) => {
  const line = roomLine({ ...FREE, ...facts }, refused);
  return typeof line === 'object' ? line.text.split(/ — |[.:!…]/)[0] : line;
};

test('a voice room says why there is no call, or that nobody is in it', () => {
  assert.equal(says({}), 'Voice chat’s empty');
  assert.equal(says({ ongoing: true }), undefined);
  assert.equal(says({ livekit: undefined }), CALL_BLOCK_HINT.asking.slice(0, -1));
  assert.equal(says({ livekit: false }), 'Your homeserver does not support calling');
  assert.equal(says({ livekit: false, ongoing: true }), undefined);
  assert.equal(says({ canCall: false, ongoing: true }), "You don't have permission to join");
  assert.equal(says({ inOtherCall: true, canCall: false }), 'Already in another call');
  assert.equal(says({ inOtherWindow: true }), 'You are in a call in another window');
  assert.equal(says({ webrtcMissing: true, inOtherWindow: true })?.slice(0, 11), 'This system');
});

test('what became of the last try is said before anything the room says', () => {
  const others = { ongoing: true };
  assert.equal(says(others, 'elsewhere'), 'You are in a call in another window');
  assert.equal(says({ canCall: false }, 'ended'), 'This call has ended');
  assert.equal(says({ livekit: false }, 'relay'), 'relay');
  // Unless the call goes on in another window, or none can be made here.
  assert.equal(says({ inOtherWindow: true }, 'relay'), 'You are in a call in another window');
  assert.equal(says({ webrtcMissing: true }, 'ended')?.slice(0, 11), 'This system');
});

test('who learns the address of this device is said once, by what decides it', () => {
  const none = { owner: undefined, disabled: false, proxied: false };
  assert.equal(addressLine(none), undefined);
  assert.equal(addressLine({ ...none, owner: 'relay' }), undefined);
  assert.match(addressLine({ ...none, proxied: true }) ?? '', /^You are using a proxy/);
  assert.match(
    addressLine({ ...none, disabled: true, proxied: true }) ?? '',
    /^Calls are turned off in Settings, under Desktop App/
  );
  assert.match(addressLine({ ...none, owner: 'direct', disabled: true }) ?? '', /directly/);
  assert.match(addressLine({ ...none, owner: 'off' }) ?? '', /^Calls are off/);
});
