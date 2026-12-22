import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackendClient } from '../../backend/client';
import { want } from './useLivekitSupport';

const settled = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const homeserver = (answers: boolean[]) => {
  let asked = 0;
  const backend = {
    request: () => {
      asked += 1;
      return answers.shift() ?? false
        ? Promise.resolve({ livekit: true })
        : Promise.reject(new Error('no answer'));
    },
  } as unknown as BackendClient;
  return { backend, asked: () => asked };
};

test('a known answer sets no timer, however many rooms want it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const intervals = t.mock.method(globalThis, 'setInterval');
  const timeouts = t.mock.method(globalThis, 'setTimeout');
  const { backend, asked } = homeserver([true]);
  for (let room = 0; room < 50; room += 1) want(backend, '@known:example.org');
  await settled();
  want(backend, '@known:example.org');
  t.mock.timers.tick(10 * 60_000);
  await settled();
  assert.equal(asked(), 1);
  assert.equal(intervals.mock.callCount() + timeouts.mock.callCount(), 0);
});

test('a failure is asked about again once a minute, while anyone wants to know', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { backend, asked } = homeserver([false, false, true]);
  const ends = [1, 2, 3].map(() => want(backend, '@failed:example.org'));
  await settled();
  assert.equal(asked(), 1);
  t.mock.timers.tick(60_100);
  await settled();
  assert.equal(asked(), 2);
  ends.forEach((end) => end());
  t.mock.timers.tick(60_100);
  await settled();
  assert.equal(asked(), 2, 'nobody wants to know');
  want(backend, '@failed:example.org');
  await settled();
  assert.equal(asked(), 3);
});
