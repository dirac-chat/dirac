import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingCall } from '../../../backend/protocol.gen';
import { claimRing, ringRef, ringRevision, ringTag, ringing, watchRingEnds } from './rings';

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

const memoryStore = () => {
  const items = new Map<string, string>();
  return {
    items,
    get length() {
      return items.size;
    },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
};
const alone = async (_name: string, decide: () => boolean) => decide();
const inFront = () => true;

test('a ring sounds in one tab once for its whole life, and a new ring sounds again', async () => {
  const store = memoryStore();
  let now = 1_000;
  const clock = () => now;
  const claim = (revision: string, until: number) =>
    claimRing(revision, until, clock, store, alone, inFront);
  assert.equal(await claim('ring:a', 31_000), true);
  // Another tab, the card drawn again after a mute, a page loaded again:
  // long after the first claim, while the ring lasts.
  now = 20_000;
  assert.equal(await claim('ring:a', 31_000), false);
  assert.equal(await claim('ring:a', 31_000), false);
  // Another ring sounds.
  assert.equal(await claim('ring:b', 50_000), true);
  // An ended ring is forgotten.
  now = 31_000;
  assert.equal(await claim('ring:c', 60_000), true);
  assert.equal(store.items.has('dirac-ring-sounded:ring:a'), false);
  assert.equal(store.items.has('dirac-ring-sounded:ring:b'), true);
});

test('without shared storage every tab sounds the ring', async () => {
  assert.equal(await claimRing('ring:a', 31_000, () => 0, undefined, alone, inFront), true);
  assert.equal(await claimRing('ring:a', 31_000, () => 0, undefined, alone, inFront), true);
});
