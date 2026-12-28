import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { BackendClient } from '../../../backend/client';
import type { Down, EventChanges, Up } from '../../../backend/protocol.gen';
import { Replica } from '../../../backend/replica';
import { FOLLOW_ON_MS, FOLLOW_WAIT_MS, watchChanges } from './changeWatch';

const PIER = '!pier:example.org';
const TIDE = '!tide:example.org';

const setup = (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent: Up[] = [];
  const transport = {
    onMessage: (_down: Down) => undefined as void,
    send: (up: Up) => {
      sent.push(up);
    },
    stage: async () => ({ id: 'none' }),
  };
  const replica = new Replica(new BackendClient(transport), { schedule: (run) => run() });
  const subs = () => sent.flatMap((up) => (up.t === 'sub' ? [up] : []));
  const tell = (roomId: string, data: EventChanges) => {
    const sub = subs().find(({ params }) => (params as { roomId: string }).roomId === roomId);
    transport.onMessage({ t: 'snap', sub: sub!.id, seq: 0, data } as Down);
  };
  const ended = () => sent.filter((up) => up.t === 'unsub').length;
  return { watch: watchChanges(replica, '@me:example.org', 'one'), subs, tell, ended };
};
const none = { seq: 0, recent: [], missed: 0 };

/** Whether it is over once everything that can run now did. */
const watching = (promise: Promise<void>) => {
  const state = { over: false };
  promise.then(() => {
    state.over = true;
  });
  return async () => {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    return state.over;
  };
};

test('the search waits until each room has said what changed in it', async (t) => {
  const { watch, subs, tell } = setup(t);
  const over = watching(watch.open([PIER, TIDE]));
  assert.equal(subs().length, 2, 'all at once');
  tell(PIER, none);
  assert.equal(await over(), false);
  tell(TIDE, { seq: 4, recent: [{ seq: 4, eventId: '$old' }], missed: 0 });
  assert.equal(await over(), true);
  assert.deepEqual([watch.seq(PIER), watch.seq(TIDE)], [0, 4]);
  assert.deepEqual(watch.since(TIDE, 3), new Set(['$old']));
  assert.deepEqual(watch.since(TIDE, 4), new Set());
});

test('it waits no longer than a second and a half, however many are silent', async (t) => {
  const { watch } = setup(t);
  const over = watching(watch.open([PIER, TIDE]));
  t.mock.timers.tick(FOLLOW_WAIT_MS - 1);
  assert.equal(await over(), false);
  t.mock.timers.tick(1);
  assert.equal(await over(), true);
  assert.equal(FOLLOW_WAIT_MS, 1_500);
  // A room already followed is not waited for once more.
  assert.equal(await watching(watch.open([PIER]))(), true);
});

test('the changes are followed for half a minute after the page', async (t) => {
  const { watch, tell, ended } = setup(t);
  const over = watching(watch.open([PIER]));
  tell(PIER, none);
  assert.equal(await over(), true);
  watch.release();
  t.mock.timers.tick(FOLLOW_ON_MS - 1);
  assert.equal(ended(), 0);
  t.mock.timers.tick(1);
  assert.equal(ended(), 1);
  assert.equal(FOLLOW_ON_MS, 30_000);
});
