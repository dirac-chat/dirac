import assert from 'node:assert/strict';
import test from 'node:test';
import type { CapturedDevice } from './frameDevices';
import {
  askAgain,
  nextAttemptParams,
  reconnectParams,
  startParams,
  startRefusal,
  startsVideo,
} from './startParams';

const ring = {
  roomId: '!room:example.org',
  caller: '@caller:example.org',
  callerDevice: 'CALLERDEV',
  generation: 1,
  notification: '$notification',
};

test('each press of Answer names itself, and its retries and reconnects keep it', () => {
  const first = startParams(ring.roomId, true, true, undefined, ring);
  const second = startParams(ring.roomId, true, true, undefined, ring);
  assert.equal(typeof first.launch, 'string');
  assert.notEqual(first.launch, second.launch);
  assert.equal(reconnectParams(undefined)(first).launch, first.launch);
});

test('a call started again joins the one going on only once it had connected', () => {
  const pref = { microphone: false, video: true, sound: true };
  const dismissed: CapturedDevice[] = ['video'];
  const embed = (connected: boolean) => ({
    connected,
    mediaChoices: () => pref,
    dismissedDevices: () => dismissed,
  });
  const started = startParams('!room:example.org', true, false);
  assert.deepEqual(reconnectParams(embed(false))(started), { ...started, pref, dismissed });
  assert.deepEqual(reconnectParams(embed(true))(started), {
    ...started,
    ongoing: true,
    pref,
    dismissed,
  });
  // One that joined a call others are in joins it again either way.
  const joined = startParams('!room:example.org', true, true);
  assert.equal(reconnectParams(embed(false))(joined).ongoing, true);
});

test('an attempt that follows by itself does not ask for what was refused; a press does', () => {
  const pref = { microphone: true, video: true, sound: true };
  const refused = { video: 'blocked' } as const;
  const embed = {
    connected: false,
    mediaChoices: () => pref,
    dismissedDevices: (): CapturedDevice[] => [],
    refusals: () => refused,
  };
  const started = startParams('!room:example.org', false, false, pref);
  const next = nextAttemptParams(embed)(started);
  assert.deepEqual(next.pref, { ...pref, video: false });
  assert.deepEqual(next.refused, refused);
  // It is the same kind of call all the same.
  assert.deepEqual([started, next].map(startsVideo), [true, true]);
  assert.equal(startsVideo({ ...next, refused: { audio: 'blocked' } }), false);
  assert.equal(startsVideo(startParams('!room:example.org', true, false)), false);

  // Retry with the frame there and without it, from the call bar.
  const pressed = [reconnectParams(embed)(next), reconnectParams(undefined)(next), askAgain(next)];
  pressed.forEach((params) => {
    assert.deepEqual(params.pref, pref);
    assert.equal(params.refused, undefined);
  });
  // One the user had off stays off.
  const muted = askAgain({ ...next, pref: { ...pref, microphone: false, video: false } });
  assert.deepEqual(muted.pref, { ...pref, microphone: false });
});

test('a call that answers no ring names no press of Answer', () => {
  assert.equal(startParams('!room:example.org', false, false).launch, undefined);
});

test('an answer refused because its call is over is told as such; a call elsewhere as before', () => {
  const ended = { code: 'bad_request', message: 'This call has ended' };
  assert.equal(startRefusal(ended, true), 'ended');
  // Only an answer is refused for that.
  assert.equal(startRefusal(ended, false), undefined);
  assert.equal(startRefusal({ code: 'conflict', message: 'in a call' }, false), 'elsewhere');
  assert.equal(startRefusal({ code: 'bad_request', message: 'the widget' }, true), undefined);
  assert.equal(startRefusal(new Error('gone'), true), undefined);
});

test('a call held for somebody whose identity was replaced asks the user, answered or not', () => {
  const held = {
    code: 'bad_request',
    message: 'someone in the room has another identity than the verified one',
  };
  assert.equal(startRefusal(held, false), 'replaced');
  assert.equal(startRefusal(held, true), 'replaced');
});
