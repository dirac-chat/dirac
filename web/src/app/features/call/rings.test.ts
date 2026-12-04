import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingCall } from '../../../backend/protocol.gen';
import { ringRef, ringRevision, ringTag, ringing, watchRingEnds } from './rings';

const ring = (over: Partial<IncomingCall> = {}): IncomingCall => ({
  roomId: '!den:example.org',
  sender: '@friend:example.org',
  callerDevice: 'PHONE',
  generation: 900,
  notification: '$a',
  expiresTs: 31_000,
  ...over,
});

test('a ring is answered and declined by what the stream gave for it', () => {
  assert.deepEqual(ringRef(ring()), {
    roomId: '!den:example.org',
    caller: '@friend:example.org',
    callerDevice: 'PHONE',
    generation: 900,
    notification: '$a',
  });
});

test('a new notification or generation of the same call is a new revision with the same tag', () => {
  const first = ring();
  assert.equal(ringTag(ring({ notification: '$b' })), ringTag(first));
  assert.notEqual(ringRevision(ring({ notification: '$b' })), ringRevision(first));
  assert.notEqual(ringRevision(ring({ generation: 5_000 })), ringRevision(first));
  assert.notEqual(ringTag(ring({ callerDevice: 'TABLET' })), ringTag(first));
});

test('a ring past its end is not shown, and the page learns its end by its own timer', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  try {
    const rings = [ring({ expiresTs: 31_000 }), ring({ roomId: '!b', expiresTs: 11_000 })];
    assert.equal(ringing(rings, Date.now()).length, 2);
    const ended: number[] = [];
    const stop = watchRingEnds(rings, () => ended.push(Date.now()));
    mock.timers.tick(9_999);
    assert.deepEqual(ended, []);
    mock.timers.tick(1);
    // No new snapshot came: the first end is seen at its time.
    assert.deepEqual(ended, [11_000]);
    assert.deepEqual(
      ringing(rings, Date.now()).map((r) => r.roomId),
      ['!den:example.org']
    );
    stop();
    const none: number[] = [];
    watchRingEnds([], () => none.push(1));
    mock.timers.tick(60_000);
    assert.deepEqual(none, []);
  } finally {
    mock.timers.reset();
  }
});

test('a ring drawn just before its end, and watched just after, goes at once', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  try {
    const rings = [ring({ expiresTs: 10_005 })];
    const drawn = ringing(rings, Date.now());
    assert.equal(drawn.length, 1);
    // The effect that watches runs after the end.
    mock.timers.tick(10);
    const ended: number[] = [];
    watchRingEnds(drawn, () => ended.push(Date.now()));
    mock.timers.tick(0);
    assert.deepEqual(ended, [10_010]);
    assert.deepEqual(ringing(rings, Date.now()), []);
  } finally {
    mock.timers.reset();
  }
});
